// The one persistent store of the router: health, capacity, admission,
// affinity, performance, speed, proof and token totals.
//
// One SQLite file carries the state every gateway worker shares. The store
// never runs `BEGIN IMMEDIATE` on the request path. A single guarded statement
// enforces a capacity limit, and single-row upserts carry every other write.
//
// The schema has `PRAGMA user_version = 2`. A file from the old router (version
// 0 with tables) is refused; the store then uses an in-memory database and
// reports the refusal once. Capacity degrades to local counting. Every method
// catches its own errors, so a storage fault cannot fail a model request.

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { report } from "../shim/contracts.mjs";
import {
  ensureTokenEpoch,
  migrateStatusV3,
  prepareStatements,
  reasonRank,
  STATE_SCHEMA,
  STATE_VERSION,
  STATUS_V3_FEATURE,
} from "./store-schema.mjs";

export { ensureTokenEpoch, migrateStatusV3, reasonRank, STATE_SCHEMA, STATE_VERSION, STATUS_V3_FEATURE };

/** How long a health row stays after its last write. */
const HEALTH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a capacity row may go untouched before another worker reaps it. */
const CAPACITY_STALE_MS = 5 * 60 * 1000;
/** Perf buckets kept beyond the 30-minute window, for a late reader. */
const PERF_RETENTION_MINUTES = 60;
/** Speed statistics older than this are dropped. */
const SPEED_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;
/** Affinity counters are minute buckets kept for five reads plus slack. */
const AFFINITY_STAT_RETENTION_MINUTES = 10;
/** Epoch totals beyond this age are diagnostics nobody asks for. */
const TOKEN_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

function finite(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback;
}

function stateName(state) {
  return state === "dead" || state === "busy" ? state : "alive";
}

export class StateStore {
  /**
   * @param {{path?: string|null, now?: () => number, worker?: string,
   *   admissionWindowMs?: number, mode?: "sqlite"|"memory"}} [options]
   */
  constructor({
    path = null,
    now = Date.now,
    worker = `${hostname()}:${process.pid}`,
    admissionWindowMs = 300_000,
    mode = "sqlite",
  } = {}) {
    this.now = now;
    this.worker = worker;
    this.admissionWindowMs = Math.max(1, admissionWindowMs);
    this.mode = mode === "memory" || path === null ? "memory" : "sqlite";
    this.path = this.mode === "memory" ? null : path;
    this.db = null;
    this.statements = null;
    this.degraded = false;
    this.fileLost = false;
    this.refusals = [];
    this.#reported = new Set();
    this.#localHeld = new Map();
    this.#localHealth = new Map();
    this.#localCooldowns = new Map();
    this.#timer = null;
    this.#lastPrune = this.now();
    this.#open();
  }

  /** A store that never touches the file system. */
  static memory(options = {}) {
    return new StateStore({ ...options, path: null, mode: "memory" });
  }

  #reported;
  #localHeld;
  #localHealth;
  #localCooldowns;
  #timer;
  #lastPrune;
  #affinityQueries = new Map();

  // ---- lifecycle ---------------------------------------------------------

  get available() {
    return this.db !== null;
  }

  #open() {
    const target = this.path ?? ":memory:";
    try {
      if (this.path) mkdirSync(dirname(this.path), { recursive: true });
      const db = new Database(target, { create: true });
      db.exec("PRAGMA busy_timeout=2000");
      db.exec("PRAGMA journal_mode=WAL");
      this.#install(db);
      this.db = db;
      this.prune(this.now());
    } catch (error) {
      this.#refuse("open", `state store cannot open ${this.path ?? "memory"}: ${error?.message ?? error}`);
    }
  }

  #install(db) {
    const existing = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
    const row = db.query("PRAGMA user_version").get();
    const version = Number(row?.user_version ?? 0);
    if (version !== 0 && version !== STATE_VERSION) {
      throw new Error(`unsupported state version ${version}`);
    }
    if (version === 0 && existing.length > 0) {
      throw new Error("legacy state file; run the v2 migration");
    }
    db.exec(STATE_SCHEMA);
    db.exec(`PRAGMA user_version = ${STATE_VERSION}`);
    migrateStatusV3(db, this.now());
    ensureTokenEpoch(db, this.now());
    this.statements = prepareStatements(db);
    this.statements.ensureMeta.run(new Date(this.now()).toISOString());
    // Written last: readers use it as the "every v3 step succeeded" marker.
    this.statements.writeMetaName.run("state_features", STATUS_V3_FEATURE);
  }

  #closeDb() {
    for (const stmt of this.#affinityQueries.values()) {
      try {
        stmt?.finalize?.();
      } catch {}
    }
    this.#affinityQueries.clear();
    if (this.statements) {
      for (const stmt of Object.values(this.statements)) {
        try {
          stmt?.finalize?.();
        } catch {}
      }
    }
    this.statements = null;
    try {
      this.db?.close();
    } catch {}
    this.db = null;
  }

  #refuse(kind, message) {
    this.degraded = true;
    this.fileLost = true;
    this.refusals.push({ kind, message });
    this.#reportOnce(kind, message);
    this.#closeDb();
    try {
      const db = new Database(":memory:", { create: true });
      db.exec("PRAGMA busy_timeout=2000");
      this.#install(db);
      this.db = db;
    } catch (error) {
      this.#reportOnce(`${kind}-memory`, `state store memory fallback failed: ${error?.message ?? error}`);
      this.db = null;
    }
  }

  #reportOnce(kind, message) {
    if (this.#reported.has(kind)) return;
    this.#reported.add(kind);
    report(message);
  }

  #fail(kind, error) {
    this.degraded = true;
    this.#reportOnce(kind, `state store ${kind} failed: ${error?.message ?? error}`);
  }

  /** Start the maintenance interval. One interval per store. */
  start(intervalMs = 60_000) {
    if (this.#timer !== null || !this.db) return;
    this.#timer = setInterval(() => this.prune(), intervalMs);
    this.#timer.unref?.();
  }

  /** Stop the maintenance interval. */
  stop() {
    if (this.#timer === null) return;
    clearInterval(this.#timer);
    this.#timer = null;
  }

  close() {
    this.stop();
    this.#closeDb();
  }

  // ---- capacity ----------------------------------------------------------

  /**
   * Take one in-flight slot for `unitKey` when the shared total stays below
   * `limit`. `limit <= 0` means unlimited and is not counted.
   * @returns {{granted: boolean, held: number}}
   */
  reserveSlot(unitKey, limit) {
    const cap = Number.isFinite(limit) ? Math.floor(limit) : 0;
    if (cap <= 0) return { granted: true, held: 0 };
    const now = this.now();
    if (this.db) {
      try {
        const result = this.statements.reserve.run(unitKey, this.worker, now, unitKey, cap);
        return { granted: result.changes === 1, held: this.heldOf(unitKey) };
      } catch (error) {
        this.#fail("reserveSlot", error);
      }
    }
    const held = this.#localHeld.get(unitKey) ?? 0;
    if (held >= cap) return { granted: false, held };
    this.#localHeld.set(unitKey, held + 1);
    this.#maybePrune(now);
    return { granted: true, held: held + 1 };
  }

  /** Give back one slot. Idempotent per reservation is the caller's duty. */
  releaseSlot(unitKey) {
    const now = this.now();
    if (this.db) {
      try {
        this.statements.dropHeld.run(now, unitKey, this.worker);
        this.statements.deleteEmpty.run(unitKey, this.worker);
      } catch (error) {
        this.#fail("releaseSlot", error);
      }
    }
    const local = this.#localHeld.get(unitKey) ?? 0;
    if (local > 1) this.#localHeld.set(unitKey, local - 1);
    else this.#localHeld.delete(unitKey);
    this.#maybePrune(now);
  }

  /** Slots open across every worker (or local slots after a failure). */
  heldOf(unitKey) {
    if (this.db) {
      try {
        return Number(this.statements.sumHeld.get(unitKey)?.held ?? 0);
      } catch (error) {
        this.#fail("heldOf", error);
      }
    }
    return this.#localHeld.get(unitKey) ?? 0;
  }

  /** All shared counts, for status and tests. */
  capacityCounts() {
    if (!this.db) return new Map(this.#localHeld);
    const counts = new Map();
    try {
      for (const row of this.statements.allHeld.all()) counts.set(row.unit, row.held);
    } catch (error) {
      this.#fail("capacityCounts", error);
    }
    return counts;
  }

  // ---- health ------------------------------------------------------------

  /** Read one row. Undefined means no cooldown has ever been recorded. */
  readHealth(key) {
    if (this.db) {
      try {
        const row = this.statements.readHealth.get(key);
        if (!row) {
          this.#localHealth.delete(key);
          return undefined;
        }
        const value = {
          state: stateName(row.state),
          until: Number(row.until ?? 0),
          reason: row.reason ?? undefined,
          fencingToken: Number(row.fencingToken ?? 0),
          probeLeaseUntil: Number(row.probeLeaseUntil ?? 0),
        };
        this.#localHealth.set(key, value);
        return { ...value };
      } catch (error) {
        this.#fail("readHealth", error);
      }
    }
    const local = this.#localHealth.get(key);
    return local ? { ...local } : undefined;
  }

  /**
   * Write health state. A fenced write applies only when the caller still owns
   * the probe lease. Neither a fenced nor an unfenced write touches the lease.
   * @returns {boolean} true when the write applied
   */
  writeHealth(key, patch = {}, { fence } = {}) {
    const now = this.now();
    const state = stateName(patch.state);
    const until = Number.isFinite(patch.until) ? Math.max(0, patch.until) : 0;
    const reason = patch.reason === undefined ? null : patch.reason;
    const rank = reasonRank(reason);
    if (this.db) {
      try {
        if (fence !== undefined && fence !== null) {
          const result = this.statements.writeHealthFenced.run({
            $key: key,
            $state: state,
            $until: until,
            $reason: reason,
            $rank: rank,
            $updatedAt: now,
            $fence: fence,
          });
          if (result.changes === 1)
            this.#localHealth.set(key, {
              state,
              until,
              reason: reason ?? undefined,
              fencingToken: fence,
              probeLeaseUntil: this.#localHealth.get(key)?.probeLeaseUntil ?? 0,
            });
          return result.changes === 1;
        }
        this.statements.writeHealth.run({
          $key: key,
          $state: state,
          $until: until,
          $reason: reason,
          $rank: rank,
          $updatedAt: now,
        });
        const current = this.readHealth(key);
        if (current) this.#localHealth.set(key, current);
        this.#maybePrune(now);
        return true;
      } catch (error) {
        this.#fail("writeHealth", error);
      }
    }
    if (fence !== undefined && fence !== null) {
      const current = this.#localHealth.get(key);
      if (!current || current.fencingToken !== fence) return false;
    }
    const current = this.#localHealth.get(key);
    if (state === "alive") {
      this.#localHealth.set(key, {
        state: "alive",
        until: 0,
        reason: undefined,
        fencingToken: current?.fencingToken ?? 0,
        probeLeaseUntil: current?.probeLeaseUntil ?? 0,
      });
      return true;
    }
    const currentRank = current ? reasonRank(current.reason) : 0;
    const currentUntil = current?.until ?? 0;
    const liveDead = current?.state === "dead" && (currentUntil === 0 || currentUntil > now);
    const busyOverDead = state === "busy" && liveDead;
    const oldDeadline = current?.state === "dead" && currentUntil === 0 ? Number.POSITIVE_INFINITY : currentUntil;
    const replace = until >= oldDeadline || rank > currentRank;
    const value = {
      state: busyOverDead ? "dead" : state,
      until: busyOverDead ? currentUntil : replace ? until : currentUntil,
      reason: busyOverDead ? current.reason : replace ? (reason ?? undefined) : current.reason,
      fencingToken: current?.fencingToken ?? 0,
      probeLeaseUntil: current?.probeLeaseUntil ?? 0,
    };
    this.#localHealth.set(key, value);
    return true;
  }

  /** Return one key to service. A fence is required only when one is given. */
  markAlive(key, { fence } = {}) {
    const now = this.now();
    if (this.db) {
      try {
        if (fence !== undefined && fence !== null) {
          const result = this.statements.markAliveFenced.run({ $key: key, $fence: fence, $updatedAt: now });
          if (result.changes === 1) {
            const current = this.#localHealth.get(key) ?? { fencingToken: fence, probeLeaseUntil: 0 };
            this.#localHealth.set(key, {
              state: "alive",
              until: 0,
              reason: undefined,
              fencingToken: current.fencingToken ?? fence,
              probeLeaseUntil: current.probeLeaseUntil ?? 0,
            });
          }
          return result.changes === 1;
        }
        this.statements.writeHealth.run({
          $key: key,
          $state: "alive",
          $until: 0,
          $reason: null,
          $rank: 0,
          $updatedAt: now,
        });
        const current = this.readHealth(key);
        if (current) this.#localHealth.set(key, current);
        this.#maybePrune(now);
        return true;
      } catch (error) {
        this.#fail("markAlive", error);
      }
    }
    return this.writeHealth(key, { state: "alive", until: 0 }, { fence });
  }

  /** Rows written at or after `ms`, oldest first. */
  listHealthChangedSince(ms) {
    if (!this.db) return [];
    try {
      return this.statements.listHealth.all(ms).map((row) => ({
        key: row.key,
        state: stateName(row.state),
        until: Number(row.until ?? 0),
        reason: row.reason ?? undefined,
        fencingToken: Number(row.fencingToken ?? 0),
        probeLeaseUntil: Number(row.probeLeaseUntil ?? 0),
        updatedAt: Number(row.updatedAt ?? 0),
      }));
    } catch (error) {
      this.#fail("listHealthChangedSince", error);
      return [];
    }
  }

  /**
   * Take the right to probe one key. A key with no row is created as ALIVE
   * with fence 1, so a first transient failure can still be probed. Every
   * successful claim rotates the fencing token, so a slower probe from an
   * earlier claim can never write its result.
   * @returns {{claimed: boolean, fence: number}}
   */
  claimProbeLease(key, leaseMs) {
    const now = this.now();
    const until = now + Math.max(1, Number.isFinite(leaseMs) ? leaseMs : 1);
    if (this.db) {
      try {
        const claimed = this.statements.claimLease.get({ $key: key, $alive: "alive", $until: until, $now: now });
        if (claimed) {
          const fence = Number(claimed.fencing_token);
          const current = this.#localHealth.get(key) ?? {
            state: "alive",
            until: 0,
            reason: undefined,
            probeLeaseUntil: 0,
          };
          this.#localHealth.set(key, { ...current, fencingToken: fence, probeLeaseUntil: until });
          return { claimed: true, fence };
        }
        const current = this.statements.readHealth.get(key);
        return { claimed: false, fence: Number(current?.fencingToken ?? 0) };
      } catch (error) {
        this.#fail("claimProbeLease", error);
      }
    }
    const current = this.#localHealth.get(key);
    if (current && current.probeLeaseUntil > now) {
      return { claimed: false, fence: current.fencingToken ?? 0 };
    }
    const fence = (current?.fencingToken ?? 0) + 1;
    const value = current
      ? { ...current, fencingToken: fence, probeLeaseUntil: until }
      : { state: "alive", until: 0, reason: undefined, fencingToken: 1, probeLeaseUntil: until };
    this.#localHealth.set(key, value);
    return { claimed: true, fence };
  }

  // ---- account cooldowns -------------------------------------------------

  /** Record or extend an account-level cooldown. */
  setAccountCooldown(accountKey, until, reason = null) {
    const target = Number.isFinite(until) ? until : 0;
    if (this.db) {
      try {
        this.statements.upsertCooldown.run({
          $account: accountKey,
          $until: target,
          $reason: reason,
          $rank: reasonRank(reason),
          $updatedAt: this.now(),
        });
        this.#maybePrune(this.now());
        return;
      } catch (error) {
        this.#fail("setAccountCooldown", error);
      }
    }
    const current = this.#localCooldowns.get(accountKey);
    if (current && current.until > target && reasonRank(reason) <= reasonRank(current.reason)) return;
    this.#localCooldowns.set(accountKey, { until: target, reason: reason ?? undefined });
  }

  /** Active cooldowns at `now`, keyed by account. */
  listAccountCooldowns(now) {
    const at = Number.isFinite(now) ? now : this.now();
    if (!this.db) return new Map(this.#localCooldowns);
    const result = new Map();
    try {
      for (const row of this.statements.selectCooldowns.all(at)) {
        result.set(row.account, { until: row.until, reason: row.reason ?? undefined });
      }
      return result;
    } catch (error) {
      this.#fail("listAccountCooldowns", error);
      return new Map(this.#localCooldowns);
    }
  }

  // ---- admission ---------------------------------------------------------

  /** Add one cache-benefit sample. */
  recordAdmission(unitKey, share, at) {
    const value = Number(share);
    if (!Number.isFinite(value)) return;
    const when = Number.isFinite(at) ? at : this.now();
    if (this.db) {
      try {
        this.statements.insertAdmission.run(unitKey, when, Math.min(1, Math.max(0, value)));
        this.#maybePrune(when);
      } catch (error) {
        this.#fail("recordAdmission", error);
      }
    }
  }

  /**
   * The `rank`-th largest share after `at`, or undefined when fewer samples
   * exist (everyone fits).
   */
  admissionThreshold(unitKey, at, rank) {
    const offset = Math.max(0, Math.floor(rank) - 1);
    if (!this.db || offset < 0) return undefined;
    try {
      const row = this.statements.thresholdAdmission.get(unitKey, at, offset);
      return row ? row.share : undefined;
    } catch (error) {
      this.#fail("admissionThreshold", error);
      return undefined;
    }
  }

  /** Samples recorded for a unit after `at`. */
  admissionCount(unitKey, at) {
    if (!this.db) return 0;
    try {
      return Number(this.statements.countAdmission.get(unitKey, at)?.n ?? 0);
    } catch (error) {
      this.#fail("admissionCount", error);
      return 0;
    }
  }

  // ---- affinity ----------------------------------------------------------

  putAffinity(digest, length, unitKey, expiresAt) {
    if (!this.db) return;
    try {
      this.statements.upsertAffinity.run(digest, Math.max(0, Math.floor(length)), unitKey, expiresAt, this.now());
    } catch (error) {
      this.#fail("putAffinity", error);
    }
  }

  /** Longest live prefix among `digests`, or undefined. */
  lookupAffinity(digests) {
    if (!this.db || !Array.isArray(digests) || digests.length === 0) return undefined;
    try {
      const query = this.#affinityQuery(digests.length);
      const row = query.get(...digests, this.now());
      return row ? { unitKey: row.unitKey, length: row.length } : undefined;
    } catch (error) {
      this.#fail("lookupAffinity", error);
      return undefined;
    }
  }

  #affinityQuery(count) {
    const cached = this.#affinityQueries.get(count);
    if (cached) return cached;
    if (this.#affinityQueries.size > 32) {
      for (const stmt of this.#affinityQueries.values()) {
        try {
          stmt?.finalize?.();
        } catch {}
      }
      this.#affinityQueries.clear();
    }
    const placeholders = new Array(count).fill("?").join(",");
    const query = this.db.prepare(
      `SELECT unit_key AS unitKey, length FROM affinity
       WHERE digest IN (${placeholders}) AND expires_at > ?
       ORDER BY length DESC, expires_at DESC LIMIT 1`,
    );
    this.#affinityQueries.set(count, query);
    return query;
  }

  /** Drop expired entries, then the oldest ones above `maxEntries`. */
  pruneAffinity(now, maxEntries) {
    if (!this.db) return;
    try {
      this.statements.pruneAffinityExpired.run(now);
      if (Number.isFinite(maxEntries) && maxEntries >= 0) {
        this.statements.pruneAffinityCount.run(maxEntries);
      }
    } catch (error) {
      this.#fail("pruneAffinity", error);
    }
  }

  /** Live affinity rows, for status and tests. */
  countAffinity() {
    if (!this.db) return 0;
    try {
      return Number(this.statements.countAffinity.get()?.n ?? 0);
    } catch (error) {
      this.#fail("countAffinity", error);
      return 0;
    }
  }

  /** Add one minute's lookup counters. Hits are a subset of lookups. */
  recordAffinityStat(minute, hits = 0, lookups = 0) {
    if (!this.db) return;
    const at = Number.isFinite(minute) ? Math.floor(minute) : Math.floor(this.now() / 60_000);
    try {
      this.statements.upsertAffinityStat.run(
        at,
        Math.max(0, Math.floor(finite(hits))),
        Math.max(0, Math.floor(finite(lookups))),
        this.now(),
      );
    } catch (error) {
      this.#fail("recordAffinityStat", error);
    }
  }

  // ---- worker heartbeat --------------------------------------------------

  /**
   * Upsert this worker's liveness row. The heartbeat runs every two seconds,
   * so the write stays a single prepared statement and never throws.
   *
   * @param {{worker: string, host?: string, pid?: number, build_version?: string,
   *   view_schema?: number, in_flight?: number, catalog_ready?: number|boolean,
   *   epoch?: string|null, updated_at?: number}} row
   */
  writeWorkerLoad(row) {
    if (!this.db) return;
    const worker = typeof row?.worker === "string" ? row.worker : "";
    if (worker === "") return;
    const updatedAt = Number.isFinite(row.updated_at) ? row.updated_at : this.now();
    const pid = Number.isFinite(row.pid) ? Math.trunc(row.pid) : 0;
    const viewSchema = Number.isFinite(row.view_schema) ? Math.trunc(row.view_schema) : 3;
    const inFlight = Math.max(0, Math.floor(finite(row.in_flight)));
    const catalogReady = row.catalog_ready === true || finite(row.catalog_ready) > 0 ? 1 : 0;
    const epoch = typeof row.epoch === "string" && row.epoch !== "" ? row.epoch : null;
    try {
      this.statements.writeWorkerLoad.run(
        worker,
        String(row.host ?? ""),
        pid,
        String(row.build_version ?? ""),
        viewSchema,
        inFlight,
        catalogReady,
        epoch,
        updatedAt,
      );
    } catch (error) {
      this.#fail("writeWorkerLoad", error);
    }
  }

  /** Remove one worker's row when it stops gracefully. */
  deleteWorkerLoad(worker) {
    if (!this.db || typeof worker !== "string" || worker === "") return;
    try {
      this.statements.deleteWorkerLoad.run(worker);
    } catch (error) {
      this.#fail("deleteWorkerLoad", error);
    }
  }

  // ---- performance -------------------------------------------------------

  /** Add one or more minute-bucket deltas. */
  addPerf(rows) {
    if (!this.db) return;
    const list = Array.isArray(rows) ? rows : [rows];
    try {
      for (const row of list) {
        if (!row?.model || !Number.isInteger(row.minute)) continue;
        this.statements.writePerf.run(
          row.model,
          row.period ?? "default",
          row.minute,
          finite(row.ttftMs),
          finite(row.ttftCount),
          finite(row.outputTokens),
          finite(row.tokenCount),
          finite(row.speedTokens),
          finite(row.generationMs),
          finite(row.speedCount),
          finite(row.totalMs),
          finite(row.totalCount),
          finite(row.totalLog),
          finite(row.totalLogSq),
          finite(row.imputedCount),
          finite(row.completeMs),
          finite(row.completeLog),
          finite(row.completeLogSq),
          finite(row.completeN ?? row.completeCount),
          finite(row.imputedMs),
          finite(row.legacyMixed),
          this.now(),
        );
      }
      this.#maybePrune(this.now());
    } catch (error) {
      this.#fail("addPerf", error);
    }
  }

  /** Every bucket of one period at or after `sinceMinute`. */
  perfWindow(period, sinceMinute) {
    if (!this.db) return [];
    try {
      return this.statements.selectPerf.all(period, sinceMinute);
    } catch (error) {
      this.#fail("perfWindow", error);
      return [];
    }
  }

  readPerfHistory(period) {
    if (!this.db) return [];
    try {
      return this.statements.selectHistory.all(period);
    } catch (error) {
      this.#fail("readPerfHistory", error);
      return [];
    }
  }

  writePerfHistory(period, rows) {
    if (!this.db) return;
    const list = Array.isArray(rows) ? rows : [rows];
    try {
      for (const row of list) {
        if (!row?.model || !Number.isFinite(row.meanLog) || !Number.isFinite(row.weight)) continue;
        this.statements.writeHistory.run(row.model, period, row.meanLog, row.weight, this.now());
      }
    } catch (error) {
      this.#fail("writePerfHistory", error);
    }
  }

  // ---- cyclic speed ------------------------------------------------------

  upsertSpeed(model, worker, gram, rhs, stats = {}) {
    if (!this.db) return;
    try {
      this.statements.upsertSpeed.run(
        model,
        worker,
        JSON.stringify(gram),
        JSON.stringify(rhs),
        finite(stats.weight),
        finite(stats.completed),
        finite(stats.censored),
        Number.isFinite(stats.updatedAt) ? stats.updatedAt : this.now(),
      );
    } catch (error) {
      this.#fail("upsertSpeed", error);
    }
  }

  /** Every worker's row. The grammar and right-hand side are JSON strings. */
  readSpeedRows() {
    if (!this.db) return [];
    try {
      return this.statements.selectSpeed.all();
    } catch (error) {
      this.#fail("readSpeedRows", error);
      return [];
    }
  }

  // ---- concurrency proof -------------------------------------------------

  /** Raise a model's verified concurrency and its expiry. */
  setProof(model, verified, until) {
    if (!this.db) return;
    const count = Number.isFinite(verified) ? Math.max(0, Math.floor(verified)) : 0;
    const expiry = Number.isFinite(until) ? until : 0;
    try {
      this.statements.upsertProof.run(model, count, expiry, this.now());
    } catch (error) {
      this.#fail("setProof", error);
    }
  }

  /** Live proof for a model, or undefined. */
  getProof(model) {
    if (!this.db) return undefined;
    try {
      const row = this.statements.selectProof.get(model, this.now());
      return row ? { verified: row.verified, until: row.until } : undefined;
    } catch (error) {
      this.#fail("getProof", error);
      return undefined;
    }
  }

  // ---- token totals ------------------------------------------------------

  /**
   * Add one completed request's provider-reported usage.
   *
   * The request-start epoch selects the `token_totals` row; a missing or
   * unknown epoch is a refusal, not a fallback to the current epoch. The same
   * transaction mirrors the aggregate into the v2 `totals` table so a code
   * rollback keeps its counters. The three-argument form is the v2 contract
   * and writes only the legacy mirror.
   *
   * A missing metric stays unobserved. Usage with no metric at all writes
   * nothing and returns false.
   *
   * @returns {boolean} true when at least one row was written
   */
  addTokenTotals(epoch, provider, model, usage) {
    let legacyOnly = false;
    if (usage === undefined && (model === undefined || typeof model === "object")) {
      legacyOnly = true;
      usage = model;
      model = provider;
      provider = epoch;
      epoch = undefined;
    }
    if (!this.db) return false;
    if (typeof provider !== "string" || provider === "" || typeof model !== "string" || model === "") return false;
    const values = {
      uncachedInput: tokenValue(usage, ["uncachedInput", "uncached_input", "input", "input_tokens"]),
      cachedInput: tokenValue(usage, ["cachedInput", "cached_input", "cached", "cache_read_input_tokens"]),
      output: tokenValue(usage, ["output", "outputTokens", "output_tokens", "completion_tokens"]),
    };
    const seenUncached = values.uncachedInput === null ? 0 : 1;
    const seenCached = values.cachedInput === null ? 0 : 1;
    const seenOutput = values.output === null ? 0 : 1;
    if (seenUncached + seenCached + seenOutput === 0) return false;
    let target = null;
    if (!legacyOnly) {
      if (typeof epoch !== "string" || epoch === "") return false;
      target = epoch;
    }
    const now = this.now();
    try {
      this.db.transaction(() => {
        if (target !== null) {
          this.statements.addEpochTotals.run(
            target,
            provider,
            model,
            values.uncachedInput ?? 0,
            values.cachedInput ?? 0,
            values.output ?? 0,
            seenUncached,
            seenCached,
            seenOutput,
            now,
          );
        }
        this.statements.addTotals.run(
          provider,
          model,
          values.uncachedInput ?? 0,
          values.cachedInput ?? 0,
          values.output ?? 0,
          seenUncached,
          seenCached,
          seenOutput,
        );
        // Keep the v2 `since` marker equal to the epoch it belongs to. A late
        // write to an older epoch must not move the current epoch's start.
        if (target !== null && target === this.statements.readMetaName.get("token_epoch")?.value) {
          const since = this.statements.readEpochRow.get(target)?.since;
          if (typeof since === "string" && since.length > 0) this.statements.writeMetaName.run("since", since);
        }
      })();
      return true;
    } catch (error) {
      this.#fail("addTokenTotals", error);
      return false;
    }
  }

  /** Current epoch id. Read-only; a request captures it before its first attempt. */
  captureTokenEpoch() {
    if (!this.db || this.fileLost) return null;
    try {
      const value = this.statements.readMetaName.get("token_epoch")?.value;
      return typeof value === "string" && value.length > 0 ? value : null;
    } catch (error) {
      this.#fail("captureTokenEpoch", error);
      return null;
    }
  }

  /**
   * One read transaction for the status page: epoch, totals, perf, speed,
   * workers, capacity, health, proof and affinity. Returns raw rows only.
   * Formatting and stale classification belong to snapshot.mjs.
   */
  readStatusData(request = {}) {
    const now = Number.isFinite(request.now) ? request.now : this.now();
    const minute = Math.floor(now / 60_000);
    const period =
      typeof request.period === "string"
        ? request.period
        : typeof request.period?.id === "string"
          ? request.period.id
          : null;
    const perfSinceMinute = Number.isFinite(request.perfSinceMinute) ? request.perfSinceMinute : minute - 29;
    const perfUntilMinute = Number.isFinite(request.perfUntilMinute) ? request.perfUntilMinute : minute;
    const affinitySinceMinute = Number.isFinite(request.affinitySinceMinute) ? request.affinitySinceMinute : minute - 4;
    const workerSince = Number.isFinite(request.workerSince) ? request.workerSince : now - CAPACITY_STALE_MS;
    const healthSince = Number.isFinite(request.healthSince) ? request.healthSince : now - HEALTH_RETENTION_MS;
    const mode = this.mode === "memory" ? "memory" : this.fileLost ? "unavailable" : "sqlite";
    const empty = (reason, statusMode = mode) => ({
      available: false,
      mode: statusMode,
      reason,
      epoch: null,
      tokenTotals: null,
      perfRows: [],
      speedRows: [],
      workerRows: [],
      capacityRows: [],
      healthRows: [],
      proofRows: [],
      affinityStats: null,
    });
    if (!this.db) return empty("共享存储不可用", "unavailable");
    // A memory database carries this process's values only. Publishing its
    // capacity, health, proof or totals through the shared read would label
    // local state as a global truth; the affinity counters stay readable for
    // local diagnostics.
    if (this.mode === "memory") {
      const bundle = empty("共享状态不可用", "memory");
      try {
        const affinity = this.statements.sumAffinity.get(affinitySinceMinute, minute);
        bundle.affinityStats = {
          hits: Number(affinity?.hits ?? 0),
          lookups: Number(affinity?.lookups ?? 0),
          sinceMinute: affinitySinceMinute,
          untilMinute: minute,
        };
      } catch (error) {
        this.#fail("readStatusData", error);
      }
      return bundle;
    }
    if (this.fileLost) return empty("共享存储不可用", "unavailable");
    try {
      return this.db.transaction(() => {
        const epochId = this.statements.readMetaName.get("token_epoch")?.value ?? null;
        const epochRow = epochId ? this.statements.readEpochRow.get(epochId) : null;
        const epoch = epochId ? { id: epochId, since: epochRow?.since ?? null } : null;
        const tokenRows = epochId ? this.statements.selectEpochTotals.all(epochId) : [];
        const affinity = this.statements.sumAffinity.get(affinitySinceMinute, minute);
        return {
          available: mode === "sqlite",
          mode,
          reason: mode === "sqlite" ? null : "共享状态不可用",
          epoch,
          tokenTotals: epoch ? { epoch, rows: tokenRows, models: tokenRows } : null,
          perfRows: this.statements.selectPerfRange.all(perfSinceMinute, perfUntilMinute, period, period),
          speedRows: this.statements.selectSpeed.all(),
          workerRows: this.statements.selectWorkerLoads.all(workerSince),
          capacityRows: this.statements.selectCapacityRows.all(workerSince),
          healthRows: this.statements.selectHealthRows.all(healthSince),
          proofRows: this.statements.selectProofRows.all(now),
          affinityStats: {
            hits: Number(affinity?.hits ?? 0),
            lookups: Number(affinity?.lookups ?? 0),
            sinceMinute: affinitySinceMinute,
            untilMinute: minute,
          },
        };
      })();
    } catch (error) {
      this.#fail("readStatusData", error);
      return empty("共享存储读取失败", "sqlite");
    }
  }

  /** Totals, coverage and the reporting epoch start. */
  readTokenTotals() {
    const empty = {
      since: null,
      totals: { uncachedInput: 0, cachedInput: 0, output: 0 },
      coverage: { complete: 0, uncachedInput: 0, cachedInput: 0, output: 0 },
      models: [],
    };
    if (!this.db) return empty;
    try {
      const sum = this.statements.sumTotals.get();
      const since = this.statements.readMeta.get()?.value ?? null;
      const models = this.statements.selectTotals.all().map((row) => ({
        provider: row.provider,
        model: row.model,
        uncachedInput: row.uncachedInput,
        cachedInput: row.cachedInput,
        output: row.output,
        complete: row.complete,
      }));
      return {
        since,
        totals: {
          uncachedInput: Number(sum?.uncachedInput ?? 0),
          cachedInput: Number(sum?.cachedInput ?? 0),
          output: Number(sum?.output ?? 0),
        },
        coverage: {
          complete: Number(sum?.complete ?? 0),
          uncachedInput: Number(sum?.seenUncached ?? 0),
          cachedInput: Number(sum?.seenCached ?? 0),
          output: Number(sum?.seenOutput ?? 0),
        },
        models,
      };
    } catch (error) {
      this.#fail("readTokenTotals", error);
      return empty;
    }
  }

  /**
   * Reset the legacy v2 totals, or begin a v3 epoch when `resetId` is given.
   *
   * The v3 form is one write transaction. A replay of the same `resetId`
   * returns the current epoch without creating another one; a second reset
   * within two seconds is a conflict so two racing clients cannot both win.
   * Old epoch rows stay readable, while the status read filters to the new
   * current epoch.
   *
   * @returns {{epoch: {id: string, since: string|null}, idempotent: boolean}
   *   | {conflict: true, epoch: {id: string, since: string|null}} | null}
   */
  resetTokenTotals(options = {}) {
    if (options === null || (options !== undefined && typeof options !== "object")) return null;
    const { resetId } = options;
    if (resetId === undefined) {
      if (!this.db) return false;
      try {
        this.db.transaction(() => {
          this.statements.clearTotals.run();
          this.statements.writeMeta.run(new Date(this.now()).toISOString());
        })();
        return true;
      } catch (error) {
        this.#fail("resetTokenTotals", error);
        return false;
      }
    }
    if (typeof resetId !== "string" || resetId === "") return null;
    if (!this.db || this.mode === "memory" || this.fileLost) return null;
    const now = this.now();
    try {
      return this.db.transaction(() => {
        const currentId = this.statements.readMetaName.get("token_epoch")?.value ?? null;
        const currentRow = currentId ? this.statements.readEpochRow.get(currentId) : null;
        const current = currentId ? { id: currentId, since: currentRow?.since ?? null } : null;
        const lastResetId = this.statements.readMetaName.get("last_reset_id")?.value ?? null;
        if (lastResetId === String(resetId) && current) return { epoch: current, idempotent: true };
        const lastResetAt = Number(this.statements.readMetaName.get("last_reset_at")?.value ?? 0);
        if (current && Number.isFinite(lastResetAt) && lastResetAt > 0 && now - lastResetAt < 2000) {
          return { conflict: true, epoch: current };
        }
        const id = `epoch_${now}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        const since = new Date(now).toISOString();
        this.statements.insertEpoch.run(id, since, now);
        this.statements.writeMetaName.run("token_epoch", id);
        this.statements.writeMetaName.run("token_epoch_since", since);
        this.statements.writeMetaName.run("last_reset_id", String(resetId));
        this.statements.writeMetaName.run("last_reset_at", String(now));
        this.statements.clearTotals.run();
        this.statements.writeMeta.run(since);
        return { epoch: { id, since }, idempotent: false };
      })();
    } catch (error) {
      this.#fail("resetTokenTotals", error);
      return null;
    }
  }

  // ---- maintenance -------------------------------------------------------

  /** Reap dead capacity rows and prune every bounded table. */
  prune(now = this.now()) {
    this.#lastPrune = now;
    if (!this.db) return;
    try {
      this.statements.touchHeld.run(now, this.worker);
      this.statements.reapHeld.run(this.worker, now - CAPACITY_STALE_MS);
      this.statements.dropEmpty.run(now - 60 * 60 * 1000);
      this.statements.pruneAdmission.run(now - this.admissionWindowMs);
      this.statements.pruneHealth.run(now - HEALTH_RETENTION_MS);
      this.statements.dropCooldowns.run(now);
      this.statements.prunePerf.run(Math.floor(now / 60_000) - PERF_RETENTION_MINUTES);
      this.statements.pruneAffinityExpired.run(now);
      this.statements.pruneWorkerLoad.run(now - CAPACITY_STALE_MS);
      this.statements.pruneAffinityStat.run(Math.floor(now / 60_000) - AFFINITY_STAT_RETENTION_MINUTES);
      this.statements.pruneProof.run(now);
      this.statements.pruneSpeed.run(now - SPEED_RETENTION_MS);
      const currentEpoch = this.statements.readMetaName.get("token_epoch")?.value ?? null;
      if (typeof currentEpoch === "string" && currentEpoch !== "") {
        const cutoff = now - TOKEN_RETENTION_MS;
        this.statements.pruneTokenTotals.run(cutoff, currentEpoch);
        this.statements.pruneTokenEpochs.run(cutoff, currentEpoch);
      }
    } catch (error) {
      this.#fail("prune", error);
    }
  }

  #maybePrune(now = this.now()) {
    if (now - this.#lastPrune < 60_000) return;
    this.prune(now);
  }
}

/** Read one token metric from the first present alias. */
function tokenValue(usage, keys) {
  for (const key of keys) {
    const value = usage?.[key];
    if (Number.isSafeInteger(value) && value >= 0) return value;
  }
  return null;
}
