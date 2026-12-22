import test from "node:test";
import assert from "node:assert/strict";
import {
  createHerdShield,
  createMemoryStore,
  shouldRecomputeEarly,
  applyTtlJitter
} from "../dist/esm/index.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("singleflight coalesces 200 concurrent cold requests into 1 origin call", async () => {
  let calls = 0;
  const gate = deferred();
  const shield = createHerdShield({ ttlMs: 60_000, jitterRatio: 0 });

  const requests = Array.from({ length: 200 }, () =>
    shield.get("home:feed", async () => {
      calls += 1;
      return gate.promise;
    })
  );

  assert.equal(shield.stats().inFlight, 1);
  gate.resolve({ items: [1, 2, 3] });

  const results = await Promise.all(requests);
  assert.equal(calls, 1);
  assert.equal(shield.stats().originFetches, 1);
  assert.equal(shield.stats().coalesced, 199);
  assert.equal(shield.stats().inFlight, 0);
  for (const r of results) {
    assert.deepEqual(r, { items: [1, 2, 3] });
  }
});

test("different keys execute concurrently without blocking each other", async () => {
  const g1 = deferred();
  const g2 = deferred();
  const shield = createHerdShield({ ttlMs: 60_000, jitterRatio: 0 });

  const p1 = shield.get("k1", () => g1.promise);
  const p2 = shield.get("k2", () => g2.promise);

  assert.equal(shield.stats().inFlight, 2);
  g2.resolve("v2");
  assert.equal(await p2, "v2");
  g1.resolve("v1");
  assert.equal(await p1, "v1");
  assert.equal(shield.stats().originFetches, 2);
});

test("XFetch triggers probabilistic early background refresh before logical expiry", async () => {
  let clock = 1_000;
  let randVal = 0.5;
  let version = 0;

  const shield = createHerdShield({
    ttlMs: 10_000,
    beta: 1.0,
    staleGraceMs: 5_000,
    jitterRatio: 0,
    now: () => clock,
    random: () => randVal
  });

  const first = await shield.getWithMeta("pricing", async () => {
    clock += 200;
    version += 1;
    return `v${version}`;
  });
  assert.equal(first.status, "miss");
  assert.equal(first.value, "v1");
  assert.equal(first.deltaMs, 200);
  assert.equal(first.expiresAt, 11_200);

  clock = 5_000;
  randVal = 0.5;
  const hit = await shield.getWithMeta("pricing", async () => {
    version += 1;
    return `v${version}`;
  });
  assert.equal(hit.status, "hit");
  assert.equal(hit.value, "v1");
  assert.equal(version, 1);

  clock = 11_100;
  randVal = 0.1;
  const early = await shield.getWithMeta("pricing", async () => {
    clock += 50;
    version += 1;
    return `v${version}`;
  });
  assert.equal(early.status, "hit-early-refresh");
  assert.equal(early.value, "v1");

  await shield.flush();
  assert.equal(version, 2);

  randVal = 0.9;
  const refreshed = await shield.getWithMeta("pricing", async () => {
    version += 1;
    return `v${version}`;
  });
  assert.equal(refreshed.status, "hit");
  assert.equal(refreshed.value, "v2");
  assert.equal(shield.stats().earlyRefreshes, 1);
});

test("concurrent early-refresh hits coalesce into 1 background origin fetch", async () => {
  let clock = 1_000;
  let randVal = 0.5;
  let calls = 0;
  const bgGate = deferred();

  const shield = createHerdShield({
    ttlMs: 10_000,
    beta: 1.0,
    staleGraceMs: 5_000,
    jitterRatio: 0,
    now: () => clock,
    random: () => randVal
  });

  await shield.get("hot", async () => {
    clock += 300;
    calls += 1;
    return "initial";
  });

  clock = 11_200;
  randVal = 0.05;

  const burst = await Promise.all(
    Array.from({ length: 50 }, () =>
      shield.getWithMeta("hot", async () => {
        calls += 1;
        return bgGate.promise;
      })
    )
  );

  assert.equal(calls, 2);
  for (const item of burst) {
    assert.equal(item.value, "initial");
    assert.equal(item.status, "hit-early-refresh");
  }

  bgGate.resolve("updated");
  await shield.flush();

  randVal = 0.99;
  const after = await shield.get("hot", async () => "unexpected");
  assert.equal(after, "updated");
});

test("SWR serves stale immediately within staleGraceMs and refreshes in background", async () => {
  let clock = 0;
  let calls = 0;
  const bgGate = deferred();

  const shield = createHerdShield({
    ttlMs: 5_000,
    beta: 0,
    staleGraceMs: 10_000,
    jitterRatio: 0,
    now: () => clock
  });

  const v1 = await shield.get("feed", async () => {
    calls += 1;
    return "stale-data";
  });
  assert.equal(v1, "stale-data");

  clock = 6_000;
  const staleRes = await shield.getWithMeta("feed", async () => {
    calls += 1;
    return bgGate.promise;
  });
  assert.equal(staleRes.status, "stale");
  assert.equal(staleRes.value, "stale-data");
  assert.equal(calls, 2);

  bgGate.resolve("fresh-data");
  await shield.flush();

  const freshRes = await shield.getWithMeta("feed", async () => "never");
  assert.equal(freshRes.status, "hit");
  assert.equal(freshRes.value, "fresh-data");
  assert.equal(shield.stats().staleHits, 1);
});

test("origin outage shield serves stale value when background refresh fails", async () => {
  let clock = 0;
  const errors = [];

  const shield = createHerdShield({
    ttlMs: 5_000,
    beta: 0,
    staleGraceMs: 10_000,
    jitterRatio: 0,
    now: () => clock,
    onError: (err, ctx) => errors.push({ err, ctx })
  });

  await shield.get("jwks", async () => ({ keys: ["k1"] }));

  clock = 7_000;
  const res = await shield.getWithMeta("jwks", async () => {
    throw new Error("database unavailable");
  });
  assert.equal(res.status, "stale");
  assert.deepEqual(res.value, { keys: ["k1"] });

  await shield.flush();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].ctx.phase, "origin-background");
  assert.equal(errors[0].ctx.key, "jwks");
  assert.equal(shield.stats().originErrors, 1);
});

test("origin outage shield falls back to stale when staleWhileRevalidate is false", async () => {
  let clock = 0;

  const shield = createHerdShield({
    ttlMs: 5_000,
    beta: 0,
    staleGraceMs: 10_000,
    staleWhileRevalidate: false,
    jitterRatio: 0,
    now: () => clock
  });

  await shield.get("config", async () => ({ plan: "pro" }));

  clock = 8_000;
  const fallback = await shield.getWithMeta("config", async () => {
    throw new Error("origin 503");
  });
  assert.equal(fallback.status, "stale-fallback");
  assert.deepEqual(fallback.value, { plan: "pro" });
  assert.equal(shield.stats().staleFallbacks, 1);
});

test("hard expiry beyond staleGraceMs propagates origin errors and recovers on retry", async () => {
  let clock = 0;
  const shield = createHerdShield({
    ttlMs: 5_000,
    beta: 0,
    staleGraceMs: 5_000,
    jitterRatio: 0,
    now: () => clock
  });

  await shield.get("item", async () => "v1");

  clock = 10_001;
  await assert.rejects(
    () =>
      shield.get("item", async () => {
        throw new Error("hard-miss-failure");
      }),
    /hard-miss-failure/
  );
  assert.equal(shield.stats().inFlight, 0);

  const recovered = await shield.get("item", async () => "v2");
  assert.equal(recovered, "v2");
});

test("automatic TTL jitter spreads expiration timestamps across bulk writes", () => {
  const low = applyTtlJitter(60_000, 0.1, () => 0);
  const mid = applyTtlJitter(60_000, 0.1, () => 0.5);
  const high = applyTtlJitter(60_000, 0.1, () => 1);
  assert.equal(low, 57_000);
  assert.equal(mid, 60_000);
  assert.equal(high, 63_000);
  assert.equal(applyTtlJitter(60_000, 0, () => 0), 60_000);
});

test("external string-based store adapter works with serialize true and full grace TTL", async () => {
  const backing = new Map();
  const recordedTtls = [];
  const redisLikeStore = {
    async get(key) {
      return backing.get(key) ?? null;
    },
    async set(key, value, ttlMs) {
      assert.equal(typeof value, "string");
      recordedTtls.push(ttlMs);
      backing.set(key, value);
    },
    async delete(key) {
      backing.delete(key);
    }
  };

  const shield = createHerdShield({
    store: redisLikeStore,
    serialize: true,
    keyPrefix: "prod:",
    ttlMs: 10_000,
    staleGraceMs: 25_000,
    jitterRatio: 0
  });

  const val = await shield.get("user:1", async () => ({ id: 1, name: "Ali" }));
  assert.deepEqual(val, { id: 1, name: "Ali" });
  assert.equal(recordedTtls[0], 35_000);
  assert.ok(backing.has("prod:user:1"));

  const hit = await shield.getWithMeta("user:1", async () => ({ id: 1, name: "Other" }));
  assert.equal(hit.status, "hit");
  assert.deepEqual(hit.value, { id: 1, name: "Ali" });

  await shield.invalidate("user:1");
  assert.equal(backing.has("prod:user:1"), false);
});

test("store read and write failures do not crash callers", async () => {
  const storeErrors = [];
  const brokenStore = {
    async get() {
      throw new Error("redis ECONNREFUSED");
    },
    async set() {
      throw new Error("redis READONLY");
    }
  };

  const shield = createHerdShield({
    store: brokenStore,
    onError: (err, ctx) => storeErrors.push(ctx.phase)
  });

  const val = await shield.get("safe", async () => "origin-ok");
  assert.equal(val, "origin-ok");
  assert.deepEqual(storeErrors, ["store-get", "store-set"]);
  assert.equal(shield.stats().storeErrors, 2);
});

test("caches falsy values accurately without treating them as misses", async () => {
  const shield = createHerdShield({ ttlMs: 60_000, beta: 0, jitterRatio: 0 });
  const cases = [
    ["zero", 0],
    ["empty", ""],
    ["false", false],
    ["null", null]
  ];

  for (const [key, expected] of cases) {
    let calls = 0;
    const first = await shield.get(key, async () => {
      calls += 1;
      return expected;
    });
    const second = await shield.getWithMeta(key, async () => {
      calls += 1;
      return "wrong";
    });
    assert.equal(first, expected);
    assert.equal(second.value, expected);
    assert.equal(second.status, "hit");
    assert.equal(calls, 1);
  }
});

test("per-caller AbortSignal aborts only the canceled caller without breaking coalesced peers", async () => {
  const gate = deferred();
  const controller = new AbortController();
  const shield = createHerdShield({ ttlMs: 60_000, jitterRatio: 0 });

  const abortedCaller = shield.get("shared", () => gate.promise, {
    signal: controller.signal
  });
  const healthyCaller = shield.get("shared", () => gate.promise);

  controller.abort(new Error("request timeout"));
  await assert.rejects(() => abortedCaller, /request timeout/);

  gate.resolve("ok");
  assert.equal(await healthyCaller, "ok");
});

test("waitUntil receives background refresh promises for Edge runtimes", async () => {
  let clock = 0;
  const registered = [];

  const shield = createHerdShield({
    ttlMs: 1_000,
    beta: 0,
    staleGraceMs: 5_000,
    jitterRatio: 0,
    now: () => clock,
    waitUntil: (p) => registered.push(p)
  });

  await shield.get("edge", async () => "v1");
  clock = 2_000;
  await shield.get("edge", async () => "v2");

  assert.equal(registered.length, 1);
  await Promise.all(registered);

  const fresh = await shield.get("edge", async () => "v3");
  assert.equal(fresh, "v2");
});

test("createMemoryStore enforces LRU maxEntries and TTL expiration", () => {
  let clock = 0;
  const store = createMemoryStore({ maxEntries: 2, now: () => clock });

  store.set("a", 1, 10_000);
  store.set("b", 2, 10_000);
  assert.equal(store.get("a"), 1);
  store.set("c", 3, 10_000);

  assert.equal(store.size, 2);
  assert.equal(store.get("b"), undefined);
  assert.equal(store.get("a"), 1);
  assert.equal(store.get("c"), 3);

  clock = 10_000;
  assert.equal(store.get("a"), undefined);
  store.clear();
  assert.equal(store.size, 0);
});

test("set, delete, clear, resetStats, and input validation behave deterministically", async () => {
  const shield = createHerdShield({ ttlMs: 10_000, jitterRatio: 0 });
  await shield.set("primed", { ok: true });

  const hit = await shield.getWithMeta("primed", async () => ({ ok: false }));
  assert.equal(hit.status, "hit");
  assert.deepEqual(hit.value, { ok: true });

  await shield.delete("primed");
  const miss = await shield.getWithMeta("primed", async () => ({ ok: false }));
  assert.equal(miss.status, "miss");
  assert.deepEqual(miss.value, { ok: false });

  shield.resetStats();
  assert.equal(shield.stats().hits, 0);
  assert.equal(shield.stats().misses, 0);

  await shield.clear();

  assert.throws(() => createHerdShield({ ttlMs: 0 }), RangeError);
  assert.throws(() => createHerdShield({ beta: -1 }), RangeError);
  assert.throws(() => createHerdShield({ staleGraceMs: -5 }), RangeError);
  assert.throws(() => createHerdShield({ jitterRatio: 1.5 }), RangeError);
  assert.throws(() => createMemoryStore({ maxEntries: 0 }), RangeError);
  assert.equal(shouldRecomputeEarly(100, 200, 10, 0), false);
});
