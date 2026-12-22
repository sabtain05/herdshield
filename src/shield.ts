import { createMemoryStore } from "./memory-store.js";
import type {
  CacheEnvelope,
  CacheStatus,
  ErrorPhase,
  GetMetaResult,
  GetOptions,
  HerdShield,
  HerdShieldOptions,
  SetOptions,
  ShieldEvent,
  ShieldStats
} from "./types.js";
import {
  applyTtlJitter,
  decodeEnvelope,
  encodeEnvelope,
  shouldRecomputeEarly
} from "./xfetch.js";

interface OriginResult<T> {
  value: T;
  envelope: CacheEnvelope<T>;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function createAbortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

function raceWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

function assertValidTtl(ttlMs: number): void {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError("ttlMs must be a positive finite number");
  }
}

function assertNonNegative(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative finite number`);
  }
}

function assertJitterRatio(value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError("jitterRatio must be a finite number between 0 and 1");
  }
}

export function createHerdShield(options: HerdShieldOptions = {}): HerdShield {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const defaultTtlMs = options.ttlMs ?? 60_000;
  const defaultBeta = options.beta ?? 1.0;
  const defaultStaleGraceMs = options.staleGraceMs ?? 30_000;
  const defaultSwr = options.staleWhileRevalidate ?? true;
  const defaultJitterRatio = options.jitterRatio ?? 0.1;
  const serialize = options.serialize ?? false;
  const keyPrefix = options.keyPrefix ?? "";
  const defaultWaitUntil = options.waitUntil;
  const onError = options.onError;
  const onEvent = options.onEvent;

  assertValidTtl(defaultTtlMs);
  assertNonNegative(defaultBeta, "beta");
  assertNonNegative(defaultStaleGraceMs, "staleGraceMs");
  assertJitterRatio(defaultJitterRatio);

  const store =
    options.store ??
    createMemoryStore({
      maxEntries: options.maxMemoryEntries ?? 1000,
      now
    });

  const inflight = new Map<string, Promise<OriginResult<unknown>>>();
  const backgroundTasks = new Set<Promise<void>>();

  const counters = {
    hits: 0,
    earlyRefreshes: 0,
    staleHits: 0,
    staleFallbacks: 0,
    misses: 0,
    coalesced: 0,
    originFetches: 0,
    originErrors: 0,
    storeErrors: 0
  };

  function emit(event: ShieldEvent): void {
    if (onEvent) {
      try {
        onEvent(event);
      } catch {
      }
    }
  }

  function reportError(error: unknown, key: string, phase: ErrorPhase): void {
    if (phase === "origin" || phase === "origin-background") {
      counters.originErrors += 1;
      emit({ type: "origin-error", key });
    } else {
      counters.storeErrors += 1;
      emit({ type: "store-error", key });
    }
    if (onError) {
      try {
        onError(error, { key, phase });
      } catch {
      }
    }
  }

  function readEnvelope<T>(
    key: string,
    storeKey: string
  ): CacheEnvelope<T> | undefined | Promise<CacheEnvelope<T> | undefined> {
    try {
      const raw = store.get(storeKey);
      if (isPromiseLike(raw)) {
        return Promise.resolve(raw).then(
          (resolved) => decodeEnvelope<T>(resolved),
          (error) => {
            reportError(error, key, "store-get");
            return undefined;
          }
        );
      }
      return decodeEnvelope<T>(raw);
    } catch (error) {
      reportError(error, key, "store-get");
      return undefined;
    }
  }

  async function writeEnvelope<T>(
    key: string,
    storeKey: string,
    envelope: CacheEnvelope<T>,
    storeTtlMs: number
  ): Promise<void> {
    try {
      await store.set(storeKey, encodeEnvelope(envelope, serialize), storeTtlMs);
    } catch (error) {
      reportError(error, key, "store-set");
    }
  }

  function buildMeta<T>(
    envelope: CacheEnvelope<T>,
    status: CacheStatus,
    currentTime: number,
    ttlMs: number
  ): GetMetaResult<T> {
    const createdAt = envelope.e - ttlMs;
    return {
      value: envelope.v,
      status,
      ageMs: Math.max(0, currentTime - createdAt),
      expiresAt: envelope.e,
      staleUntil: envelope.g,
      deltaMs: envelope.d
    };
  }

  function startOrJoinOrigin<T>(
    key: string,
    storeKey: string,
    loader: () => T | Promise<T>,
    ttlMs: number,
    staleGraceMs: number,
    jitterRatio: number,
    background: boolean
  ): { promise: Promise<OriginResult<T>>; joined: boolean } {
    const existing = inflight.get(storeKey);
    if (existing) {
      counters.coalesced += 1;
      emit({ type: "coalesced", key });
      return {
        promise: existing as Promise<OriginResult<T>>,
        joined: true
      };
    }

    counters.originFetches += 1;
    const promise = (async (): Promise<OriginResult<T>> => {
      const start = now();
      try {
        const value = await loader();
        const end = now();
        const deltaMs = Math.max(1, end - start);
        const effectiveTtlMs = applyTtlJitter(ttlMs, jitterRatio, random);
        const expiresAt = end + effectiveTtlMs;
        const staleUntil = expiresAt + staleGraceMs;
        const envelope: CacheEnvelope<T> = {
          __hs: 1,
          v: value,
          e: expiresAt,
          d: deltaMs,
          g: staleUntil
        };
        await writeEnvelope(key, storeKey, envelope, effectiveTtlMs + staleGraceMs);
        return { value, envelope };
      } catch (error) {
        reportError(error, key, background ? "origin-background" : "origin");
        throw error;
      } finally {
        inflight.delete(storeKey);
      }
    })();

    inflight.set(storeKey, promise as Promise<OriginResult<unknown>>);
    return { promise, joined: false };
  }

  function scheduleBackground<T>(
    key: string,
    storeKey: string,
    loader: () => T | Promise<T>,
    ttlMs: number,
    staleGraceMs: number,
    jitterRatio: number,
    waitUntil?: (promise: Promise<unknown>) => void
  ): void {
    if (inflight.has(storeKey)) {
      return;
    }
    const { promise } = startOrJoinOrigin(
      key,
      storeKey,
      loader,
      ttlMs,
      staleGraceMs,
      jitterRatio,
      true
    );
    const settled = promise.then(
      () => undefined,
      () => undefined
    );
    backgroundTasks.add(settled);
    settled.finally(() => {
      backgroundTasks.delete(settled);
    });
    const hook = waitUntil ?? defaultWaitUntil;
    if (hook) {
      try {
        hook(settled);
      } catch {
      }
    }
  }

  async function getWithMeta<T>(
    key: string,
    loader: () => T | Promise<T>,
    getOptions: GetOptions = {}
  ): Promise<GetMetaResult<T>> {
    const ttlMs = getOptions.ttlMs ?? defaultTtlMs;
    const beta = getOptions.beta ?? defaultBeta;
    const staleGraceMs = getOptions.staleGraceMs ?? defaultStaleGraceMs;
    const swr = getOptions.staleWhileRevalidate ?? defaultSwr;
    const jitterRatio = getOptions.jitterRatio ?? defaultJitterRatio;
    const signal = getOptions.signal;
    const waitUntil = getOptions.waitUntil;

    assertValidTtl(ttlMs);
    assertNonNegative(beta, "beta");
    assertNonNegative(staleGraceMs, "staleGraceMs");
    assertJitterRatio(jitterRatio);

    if (signal?.aborted) {
      throw signal.reason ?? createAbortError();
    }

    const storeKey = keyPrefix + key;
    const maybeEnvelope = readEnvelope<T>(key, storeKey);
    const envelope = isPromiseLike(maybeEnvelope)
      ? await raceWithSignal(Promise.resolve(maybeEnvelope), signal)
      : maybeEnvelope;
    const currentTime = now();

    if (envelope) {
      if (currentTime < envelope.e) {
        if (shouldRecomputeEarly(currentTime, envelope.e, envelope.d, beta, random)) {
          counters.hits += 1;
          counters.earlyRefreshes += 1;
          emit({ type: "hit-early-refresh", key, deltaMs: envelope.d });
          scheduleBackground(
            key,
            storeKey,
            loader,
            ttlMs,
            staleGraceMs,
            jitterRatio,
            waitUntil
          );
          return buildMeta(envelope, "hit-early-refresh", currentTime, ttlMs);
        }
        counters.hits += 1;
        emit({ type: "hit", key, deltaMs: envelope.d });
        return buildMeta(envelope, "hit", currentTime, ttlMs);
      }

      if (currentTime < envelope.g) {
        if (swr) {
          counters.staleHits += 1;
          emit({ type: "stale", key, deltaMs: envelope.d });
          scheduleBackground(
            key,
            storeKey,
            loader,
            ttlMs,
            staleGraceMs,
            jitterRatio,
            waitUntil
          );
          return buildMeta(envelope, "stale", currentTime, ttlMs);
        }

        const { promise } = startOrJoinOrigin(
          key,
          storeKey,
          loader,
          ttlMs,
          staleGraceMs,
          jitterRatio,
          false
        );
        try {
          const result = await raceWithSignal(promise, signal);
          counters.misses += 1;
          emit({ type: "miss", key, deltaMs: result.envelope.d });
          return {
            value: result.value,
            status: "miss",
            ageMs: 0,
            expiresAt: result.envelope.e,
            staleUntil: result.envelope.g,
            deltaMs: result.envelope.d
          };
        } catch (error) {
          if (signal?.aborted) {
            throw error;
          }
          counters.staleFallbacks += 1;
          emit({ type: "stale-fallback", key, deltaMs: envelope.d });
          return buildMeta(envelope, "stale-fallback", now(), ttlMs);
        }
      }
    }

    const { promise } = startOrJoinOrigin(
      key,
      storeKey,
      loader,
      ttlMs,
      staleGraceMs,
      jitterRatio,
      false
    );
    const result = await raceWithSignal(promise, signal);
    counters.misses += 1;
    emit({ type: "miss", key, deltaMs: result.envelope.d });
    return {
      value: result.value,
      status: "miss",
      ageMs: 0,
      expiresAt: result.envelope.e,
      staleUntil: result.envelope.g,
      deltaMs: result.envelope.d
    };
  }

  async function get<T>(
    key: string,
    loader: () => T | Promise<T>,
    getOptions?: GetOptions
  ): Promise<T> {
    const result = await getWithMeta(key, loader, getOptions);
    return result.value;
  }

  async function set<T>(
    key: string,
    value: T,
    setOptions: SetOptions = {}
  ): Promise<void> {
    const ttlMs = setOptions.ttlMs ?? defaultTtlMs;
    const staleGraceMs = setOptions.staleGraceMs ?? defaultStaleGraceMs;
    const jitterRatio = setOptions.jitterRatio ?? defaultJitterRatio;
    const deltaMs = setOptions.deltaMs ?? 1;

    assertValidTtl(ttlMs);
    assertNonNegative(staleGraceMs, "staleGraceMs");
    assertJitterRatio(jitterRatio);
    assertNonNegative(deltaMs, "deltaMs");

    const storeKey = keyPrefix + key;
    const effectiveTtlMs = applyTtlJitter(ttlMs, jitterRatio, random);
    const currentTime = now();
    const expiresAt = currentTime + effectiveTtlMs;
    const staleUntil = expiresAt + staleGraceMs;
    const envelope: CacheEnvelope<T> = {
      __hs: 1,
      v: value,
      e: expiresAt,
      d: Math.max(1, deltaMs),
      g: staleUntil
    };
    await writeEnvelope(key, storeKey, envelope, effectiveTtlMs + staleGraceMs);
  }

  async function remove(key: string): Promise<void> {
    const storeKey = keyPrefix + key;
    if (!store.delete) {
      return;
    }
    try {
      await store.delete(storeKey);
    } catch (error) {
      reportError(error, key, "store-delete");
    }
  }

  async function clear(): Promise<void> {
    if (!store.clear) {
      return;
    }
    try {
      await store.clear();
    } catch (error) {
      reportError(error, "", "store-clear");
    }
  }

  function stats(): ShieldStats {
    return {
      ...counters,
      inFlight: inflight.size
    };
  }

  function resetStats(): void {
    counters.hits = 0;
    counters.earlyRefreshes = 0;
    counters.staleHits = 0;
    counters.staleFallbacks = 0;
    counters.misses = 0;
    counters.coalesced = 0;
    counters.originFetches = 0;
    counters.originErrors = 0;
    counters.storeErrors = 0;
  }

  async function flush(): Promise<void> {
    while (backgroundTasks.size > 0) {
      await Promise.allSettled(Array.from(backgroundTasks));
    }
  }

  return {
    get,
    getWithMeta,
    set,
    delete: remove,
    invalidate: remove,
    clear,
    stats,
    resetStats,
    flush
  };
}
