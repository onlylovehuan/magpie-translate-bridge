import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { cacheFilePath, resolveMagpieConfigDir } from "./config.mjs";

export function cacheKey({ model, prompt, source }) {
  return createHash("sha256")
    .update(String(model || ""))
    .update("\0")
    .update(String(prompt || ""))
    .update("\0")
    .update(String(source || ""))
    .digest("hex");
}

export class TranslationCache {
  constructor({ filePath, maxEntries = 4000 } = {}) {
    this.filePath = filePath || cacheFilePath(resolveMagpieConfigDir());
    this.maxEntries = maxEntries;
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
    this.dirty = false;
    this.saveTimer = null;
    this.loaded = false;
  }

  ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8"));
      const entries = Array.isArray(raw?.entries) ? raw.entries : [];
      for (const item of entries) {
        if (Array.isArray(item) && typeof item[0] === "string" && typeof item[1] === "string") {
          this.map.set(item[0], item[1]);
        }
      }
      this.prune();
    } catch {
      // corrupted cache file is ignored and rebuilt lazily
    }
  }

  setMaxEntries(maxEntries) {
    if (Number.isFinite(Number(maxEntries)) && Number(maxEntries) >= 100) {
      this.maxEntries = Math.round(Number(maxEntries));
      this.prune();
    }
  }

  get(key) {
    this.ensureLoaded();
    const val = this.map.get(key);
    if (val === undefined) {
      this.misses += 1;
      return undefined;
    }
    // LRU refresh
    this.map.delete(key);
    this.map.set(key, val);
    this.hits += 1;
    return val;
  }

  set(key, value) {
    this.ensureLoaded();
    if (typeof key !== "string" || typeof value !== "string") return;
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    this.prune();
    this.scheduleFlush();
  }

  prune() {
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  scheduleFlush() {
    this.dirty = true;
    if (!this.filePath || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushSync();
    }, 300);
    if (typeof this.saveTimer.unref === "function") this.saveTimer.unref();
  }

  flushSync() {
    if (!this.dirty || !this.filePath) return;
    this.dirty = false;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const payload = JSON.stringify({
        version: 1,
        entries: Array.from(this.map.entries()),
      });
      const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, payload, { mode: 0o600 });
      renameSync(tmp, this.filePath);
    } catch {
      // persistence failure must not break live traffic
    }
  }

  clear() {
    this.ensureLoaded();
    this.map.clear();
    this.hits = 0;
    this.misses = 0;
    this.dirty = true;
    this.flushSync();
  }

  stats() {
    this.ensureLoaded();
    return {
      size: this.map.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
    };
  }
}
