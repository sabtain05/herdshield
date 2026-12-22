# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-22

### Added

- Core `createHerdShield` cache stampede firewall with Probabilistic Early Expiration (XFetch), in-process singleflight coalescing, stale-while-revalidate, origin outage fallback, and automatic TTL jitter.
- Built-in bounded O(1) LRU and TTL memory store via `createMemoryStore`.
- Storage-agnostic 2-method `CacheStore` adapter interface with optional JSON serialization (`serialize: true`) and key prefixing (`keyPrefix`).
- Per-caller `AbortSignal` support that isolates aborts without canceling shared in-flight origin fetches.
- Edge-native `waitUntil` background refresh registration and `flush()` graceful shutdown helper.
- Observability APIs: `getWithMeta()`, `stats()`, `resetStats()`, `onEvent`, and `onError`.
- Dual ESM and CommonJS builds with full TypeScript type definitions.
