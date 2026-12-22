import type { MemoryStore, MemoryStoreOptions } from "./types.js";

interface MemoryEntry {
  value: unknown;
  expiresAt: number;
}

export function createMemoryStore(options: MemoryStoreOptions = {}): MemoryStore {
  const maxEntries = options.maxEntries ?? 1000;
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError("maxEntries must be a positive integer");
  }
  const now = options.now ?? Date.now;
  const entries = new Map<string, MemoryEntry>();

  return {
    get(key: string): unknown {
      const entry = entries.get(key);
      if (!entry) {
        return undefined;
      }
      if (now() >= entry.expiresAt) {
        entries.delete(key);
        return undefined;
      }
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },

    set(key: string, value: unknown, ttlMs: number): void {
      if (ttlMs <= 0) {
        entries.delete(key);
        return;
      }
      if (entries.has(key)) {
        entries.delete(key);
      } else if (entries.size >= maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey !== undefined) {
          entries.delete(oldestKey);
        }
      }
      entries.set(key, {
        value,
        expiresAt: now() + ttlMs
      });
    },

    delete(key: string): void {
      entries.delete(key);
    },

    clear(): void {
      entries.clear();
    },

    get size(): number {
      return entries.size;
    }
  };
}
