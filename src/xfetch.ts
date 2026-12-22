import type { CacheEnvelope } from "./types.js";

export function shouldRecomputeEarly(
  now: number,
  expiresAt: number,
  deltaMs: number,
  beta: number,
  random: () => number = Math.random
): boolean {
  if (beta <= 0 || deltaMs <= 0) {
    return false;
  }
  const u = random();
  const safeU = u <= 0 ? Number.MIN_VALUE : u >= 1 ? 1 - Number.EPSILON : u;
  return now - deltaMs * beta * Math.log(safeU) >= expiresAt;
}

export function applyTtlJitter(
  ttlMs: number,
  jitterRatio: number,
  random: () => number = Math.random
): number {
  if (jitterRatio <= 0) {
    return Math.max(1, Math.round(ttlMs));
  }
  const clamped = jitterRatio > 1 ? 1 : jitterRatio;
  const factor = 1 + (random() - 0.5) * clamped;
  return Math.max(1, Math.round(ttlMs * factor));
}

export function isCacheEnvelope(value: unknown): value is CacheEnvelope<unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    candidate.__hs === 1 &&
    typeof candidate.e === "number" &&
    typeof candidate.d === "number" &&
    typeof candidate.g === "number"
  );
}

export function encodeEnvelope<T>(
  envelope: CacheEnvelope<T>,
  serialize: boolean
): unknown {
  return serialize ? JSON.stringify(envelope) : envelope;
}

export function decodeEnvelope<T>(raw: unknown): CacheEnvelope<T> | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isCacheEnvelope(parsed) ? (parsed as CacheEnvelope<T>) : undefined;
    } catch {
      return undefined;
    }
  }
  return isCacheEnvelope(raw) ? (raw as CacheEnvelope<T>) : undefined;
}
