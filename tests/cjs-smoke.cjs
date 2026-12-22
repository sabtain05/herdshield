const assert = require("node:assert/strict");
const {
  createHerdShield,
  createMemoryStore,
  shouldRecomputeEarly,
  applyTtlJitter
} = require("../dist/cjs/index.js");

(async () => {
  assert.equal(typeof createHerdShield, "function");
  assert.equal(typeof createMemoryStore, "function");
  assert.equal(typeof shouldRecomputeEarly, "function");
  assert.equal(typeof applyTtlJitter, "function");

  const shield = createHerdShield({ ttlMs: 5000, jitterRatio: 0 });
  const first = await shield.get("cjs-key", async () => "cjs-ok");
  const second = await shield.getWithMeta("cjs-key", async () => "unexpected");

  assert.equal(first, "cjs-ok");
  assert.equal(second.value, "cjs-ok");
  assert.equal(second.status, "hit");
  console.log("CJS smoke test passed");
})();
