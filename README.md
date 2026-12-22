# herdshield

Zero-dependency, storage-agnostic cache stampede firewall combining **Probabilistic Early Expiration (XFetch)**, **In-Process Singleflight Coalescing**, **Stale-While-Revalidate + Origin Outage Shield**, and **Automatic TTL Jitter**.

Runs anywhere JavaScript runs: Node.js, Next.js, Cloudflare Workers, Vercel Edge, Deno, and Bun.

## The Problem

When a hot cache key expires under high concurrency, hundreds or thousands of requests miss simultaneously and hit your database or LLM API at once, causing CPU spikes, connection pool exhaustion, and cascading 502s. Distributed mutex locks add round-trips, deadlock risk, and tail-latency spikes.

`herdshield` eliminates thundering herds with zero distributed locks:

- **Probabilistic Early Expiration (XFetch):** Stores compute duration (`delta`) alongside each value and evaluates `now - delta * beta * Math.log(Math.random()) >= expiresAt`. One request refreshes early in the background before the key expires, while all other callers get instant 0ms cache hits.
- **In-Process Singleflight Coalescing:** Concurrent cold misses for the same key share a single in-flight `Promise`, preventing duplicate origin queries. Per-caller `AbortSignal` cancels only the individual caller without aborting peers.
- **Stale-While-Revalidate + Origin Outage Shield:** Within `staleGraceMs`, callers immediately receive the last known good value during background refreshes or origin outages instead of 500 errors.
- **Automatic TTL Jitter:** Spreads bulk key expirations across a configurable jitter window so keys populated together never expire at the same millisecond.
- **Storage-Agnostic & Edge-Native:** Defaults to a bounded O(1) LRU memory store or wraps any 2-method `{ get, set }` adapter (Redis, Upstash, Cloudflare KV) with optional `waitUntil` support for serverless and Edge runtimes.

## Installation

```bash
npm install herdshield
```

## Quick Start

```ts
import { createHerdShield } from "herdshield";

const shield = createHerdShield({
  ttlMs: 60_000,
  beta: 1.0,
  staleGraceMs: 30_000
});

const feed = await shield.get(
  "home:feed",
  async () => db.query("SELECT * FROM posts LIMIT 50"),
  { ttlMs: 60_000 }
);
```

## Storage Adapters

### Redis (`ioredis`)

```ts
import Redis from "ioredis";
import { createHerdShield } from "herdshield";

const redis = new Redis(process.env.REDIS_URL);

const shield = createHerdShield({
  serialize: true,
  keyPrefix: "api:",
  store: {
    get: (key) => redis.get(key),
    set: (key, value, ttlMs) => redis.set(key, value as string, "PX", ttlMs),
    delete: (key) => redis.del(key)
  }
});
```

### Upstash Redis

```ts
import { Redis } from "@upstash/redis";
import { createHerdShield } from "herdshield";

const redis = Redis.fromEnv();

const shield = createHerdShield({
  store: {
    get: (key) => redis.get(key),
    set: (key, value, ttlMs) => redis.set(key, value, { px: ttlMs }),
    delete: (key) => redis.del(key)
  }
});
```

### Cloudflare Workers KV

```ts
import { createHerdShield } from "herdshield";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const shield = createHerdShield({
      serialize: true,
      waitUntil: (promise) => ctx.waitUntil(promise),
      store: {
        get: (key) => env.CACHE_KV.get(key),
        set: (key, value, ttlMs) =>
          env.CACHE_KV.put(key, value as string, {
            expirationTtl: Math.max(60, Math.ceil(ttlMs / 1000))
          }),
        delete: (key) => env.CACHE_KV.delete(key)
      }
    });

    const data = await shield.get("pricing", () => fetchPricing(), {
      ttlMs: 60_000,
      staleGraceMs: 30_000
    });

    return Response.json(data);
  }
};
```

## API Reference

### `createHerdShield(options?)`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `store` | `CacheStore` | Built-in LRU `Map` | Custom `{ get, set, delete?, clear? }` storage adapter |
| `ttlMs` | `number` | `60000` | Default logical TTL in milliseconds |
| `beta` | `number` | `1.0` | XFetch aggressiveness (`0` disables early refresh; higher refreshes earlier) |
| `staleGraceMs` | `number` | `30000` | Grace window after logical expiry for SWR and outage fallback |
| `staleWhileRevalidate` | `boolean` | `true` | Serve stale immediately while refreshing in background; if `false`, awaits refresh and falls back to stale on origin error |
| `jitterRatio` | `number` | `0.1` | Symmetric TTL jitter window (`0` disables jitter; `0.1` applies ±5%) |
| `serialize` | `boolean` | `false` | JSON-stringify envelopes before `store.set` for string-only stores |
| `keyPrefix` | `string` | `""` | Namespace prefix prepended to all store keys |
| `maxMemoryEntries` | `number` | `1000` | Max entries for the default in-memory LRU store |
| `waitUntil` | `(p: Promise<unknown>) => void` | `undefined` | Hook to keep background refreshes alive in Edge/serverless runtimes |
| `onError` | `(error, context) => void` | `undefined` | Error observer for origin and store failures |
| `onEvent` | `(event) => void` | `undefined` | Telemetry hook for hits, early refreshes, stale serves, and coalescing |

### Shield Methods

- `shield.get(key, loader, options?)` — Returns cached or freshly loaded value `Promise<T>`.
- `shield.getWithMeta(key, loader, options?)` — Returns `{ value, status, ageMs, expiresAt, staleUntil, deltaMs }`.
- `shield.set(key, value, options?)` — Manually primes a key with envelope metadata and TTL jitter.
- `shield.delete(key)` / `shield.invalidate(key)` — Deletes a key from the backing store.
- `shield.clear()` — Clears the backing store if supported.
- `shield.stats()` — Returns `{ hits, earlyRefreshes, staleHits, staleFallbacks, misses, coalesced, originFetches, originErrors, storeErrors, inFlight }`.
- `shield.resetStats()` — Resets all counters to zero.
- `shield.flush()` — Awaits all active background refresh promises.

### Utility Exports

- `createMemoryStore(options?)` — Standalone bounded O(1) LRU + TTL `CacheStore`.
- `shouldRecomputeEarly(now, expiresAt, deltaMs, beta, random?)` — Pure XFetch decision predicate.
- `applyTtlJitter(ttlMs, jitterRatio, random?)` — Symmetric TTL jitter helper.

## License

MIT

---

<strong>A Sabtain Ali Production</strong>
