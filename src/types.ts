export interface CacheEnvelope<T = unknown> {
  __hs: 1;
  v: T;
  e: number;
  d: number;
  g: number;
}

export interface CacheStore {
  get(key: string): unknown | Promise<unknown>;
  set(key: string, value: unknown, ttlMs: number): void | Promise<void>;
  delete?(key: string): void | Promise<void>;
  clear?(): void | Promise<void>;
}

export interface MemoryStoreOptions {
  maxEntries?: number;
  now?: () => number;
}

export interface MemoryStore extends CacheStore {
  delete(key: string): void;
  clear(): void;
  readonly size: number;
}

export type CacheStatus =
  | "hit"
  | "hit-early-refresh"
  | "stale"
  | "stale-fallback"
  | "miss";

export type ErrorPhase =
  | "origin"
  | "origin-background"
  | "store-get"
  | "store-set"
  | "store-delete"
  | "store-clear";

export interface ErrorContext {
  key: string;
  phase: ErrorPhase;
}

export interface ShieldEvent {
  type: CacheStatus | "coalesced" | "origin-error" | "store-error";
  key: string;
  deltaMs?: number;
}

export interface HerdShieldOptions {
  store?: CacheStore;
  ttlMs?: number;
  beta?: number;
  staleGraceMs?: number;
  staleWhileRevalidate?: boolean;
  jitterRatio?: number;
  serialize?: boolean;
  keyPrefix?: string;
  maxMemoryEntries?: number;
  waitUntil?: (promise: Promise<unknown>) => void;
  onError?: (error: unknown, context: ErrorContext) => void;
  onEvent?: (event: ShieldEvent) => void;
  now?: () => number;
  random?: () => number;
}

export interface GetOptions {
  ttlMs?: number;
  beta?: number;
  staleGraceMs?: number;
  staleWhileRevalidate?: boolean;
  jitterRatio?: number;
  signal?: AbortSignal;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface SetOptions {
  ttlMs?: number;
  staleGraceMs?: number;
  jitterRatio?: number;
  deltaMs?: number;
}

export interface GetMetaResult<T> {
  value: T;
  status: CacheStatus;
  ageMs: number;
  expiresAt: number;
  staleUntil: number;
  deltaMs: number;
}

export interface ShieldStats {
  hits: number;
  earlyRefreshes: number;
  staleHits: number;
  staleFallbacks: number;
  misses: number;
  coalesced: number;
  originFetches: number;
  originErrors: number;
  storeErrors: number;
  inFlight: number;
}

export interface HerdShield {
  get<T>(
    key: string,
    loader: () => T | Promise<T>,
    options?: GetOptions
  ): Promise<T>;
  getWithMeta<T>(
    key: string,
    loader: () => T | Promise<T>,
    options?: GetOptions
  ): Promise<GetMetaResult<T>>;
  set<T>(key: string, value: T, options?: SetOptions): Promise<void>;
  delete(key: string): Promise<void>;
  invalidate(key: string): Promise<void>;
  clear(): Promise<void>;
  stats(): ShieldStats;
  resetStats(): void;
  flush(): Promise<void>;
}
