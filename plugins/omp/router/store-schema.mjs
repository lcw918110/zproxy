// Canonical SQLite v2/v3 DDL, additive migrations, cooldown reason ranking,
// and prepared statement registry for StateStore.

import { randomUUID } from "node:crypto";

/** Schema version of a v2 file. */
export const STATE_VERSION = 2;
/** Metadata marker written last by the additive status-page v3 migration. */
export const STATUS_V3_FEATURE = "status-v3";

/** Canonical v2 schema. A migration must create exactly these tables. */
export const STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS health (
  key TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  until INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  reason_rank INTEGER NOT NULL DEFAULT 0,
  fencing_token INTEGER NOT NULL DEFAULT 0,
  probe_lease_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS health_updated ON health (updated_at);

CREATE TABLE IF NOT EXISTS capacity (
  unit TEXT NOT NULL,
  worker TEXT NOT NULL,
  held INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (unit, worker)
);
CREATE INDEX IF NOT EXISTS capacity_updated ON capacity (updated_at);

CREATE TABLE IF NOT EXISTS account_cooldown (
  account TEXT PRIMARY KEY,
  until INTEGER NOT NULL,
  reason TEXT,
  reason_rank INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admission (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  unit TEXT NOT NULL,
  at INTEGER NOT NULL,
  share REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS admission_unit_at ON admission (unit, at);
CREATE INDEX IF NOT EXISTS admission_at ON admission (at);

CREATE TABLE IF NOT EXISTS affinity (
  digest TEXT PRIMARY KEY,
  length INTEGER NOT NULL,
  unit_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS affinity_expires ON affinity (expires_at);

CREATE TABLE IF NOT EXISTS perf (
  model TEXT NOT NULL,
  period TEXT NOT NULL,
  minute INTEGER NOT NULL,
  ttft_ms REAL NOT NULL DEFAULT 0,
  ttft_n INTEGER NOT NULL DEFAULT 0,
  out_tokens REAL NOT NULL DEFAULT 0,
  token_n INTEGER NOT NULL DEFAULT 0,
  speed_tokens REAL NOT NULL DEFAULT 0,
  gen_ms REAL NOT NULL DEFAULT 0,
  speed_n INTEGER NOT NULL DEFAULT 0,
  total_ms REAL NOT NULL DEFAULT 0,
  total_n INTEGER NOT NULL DEFAULT 0,
  total_log REAL NOT NULL DEFAULT 0,
  total_log_sq REAL NOT NULL DEFAULT 0,
  imputed_n INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (model, period, minute)
);
CREATE INDEX IF NOT EXISTS perf_minute ON perf (minute);

CREATE TABLE IF NOT EXISTS perf_history (
  model TEXT NOT NULL,
  period TEXT NOT NULL,
  mean_log REAL NOT NULL,
  weight REAL NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (model, period)
);

CREATE TABLE IF NOT EXISTS speed (
  model TEXT NOT NULL,
  worker TEXT NOT NULL,
  gram TEXT NOT NULL,
  rhs TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 0,
  completed REAL NOT NULL DEFAULT 0,
  censored REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (model, worker)
);

CREATE TABLE IF NOT EXISTS proof (
  model TEXT PRIMARY KEY,
  verified INTEGER NOT NULL,
  until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS totals (
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  uncached_input INTEGER NOT NULL DEFAULT 0,
  cached_input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  complete INTEGER NOT NULL DEFAULT 0,
  seen_uncached INTEGER NOT NULL DEFAULT 0,
  seen_cached INTEGER NOT NULL DEFAULT 0,
  seen_output INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, model)
);

CREATE TABLE IF NOT EXISTS metadata (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export const HEALTH_ROW = `key, state, until, reason, fencing_token AS fencingToken,
  probe_lease_until AS probeLeaseUntil`;

export const PERF_WRITE = `INSERT INTO perf (
  model, period, minute, ttft_ms, ttft_n, out_tokens, token_n, speed_tokens,
  gen_ms, speed_n, total_ms, total_n, total_log, total_log_sq, imputed_n,
  complete_ms, complete_log, complete_log_sq, complete_n, imputed_ms,
  legacy_mixed, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(model, period, minute) DO UPDATE SET
  ttft_ms = perf.ttft_ms + excluded.ttft_ms,
  ttft_n = perf.ttft_n + excluded.ttft_n,
  out_tokens = perf.out_tokens + excluded.out_tokens,
  token_n = perf.token_n + excluded.token_n,
  speed_tokens = perf.speed_tokens + excluded.speed_tokens,
  gen_ms = perf.gen_ms + excluded.gen_ms,
  speed_n = perf.speed_n + excluded.speed_n,
  total_ms = perf.total_ms + excluded.total_ms,
  total_n = perf.total_n + excluded.total_n,
  total_log = perf.total_log + excluded.total_log,
  total_log_sq = perf.total_log_sq + excluded.total_log_sq,
  imputed_n = perf.imputed_n + excluded.imputed_n,
  complete_ms = perf.complete_ms + excluded.complete_ms,
  complete_log = perf.complete_log + excluded.complete_log,
  complete_log_sq = perf.complete_log_sq + excluded.complete_log_sq,
  complete_n = perf.complete_n + excluded.complete_n,
  imputed_ms = perf.imputed_ms + excluded.imputed_ms,
  legacy_mixed = MAX(perf.legacy_mixed, excluded.legacy_mixed),
  updated_at = excluded.updated_at`;

/** Perf columns the status page reads, including the complete-only fields. */
export const PERF_V3_ROW = `model, period, minute, ttft_ms AS ttftMs, ttft_n AS ttftCount,
  out_tokens AS outputTokens, token_n AS tokenCount, speed_tokens AS speedTokens,
  gen_ms AS generationMs, speed_n AS speedCount, total_ms AS totalMs,
  total_n AS totalCount, total_log AS totalLog, total_log_sq AS totalLogSq,
  imputed_n AS imputedCount, complete_ms AS completeMs, complete_log AS completeLog,
  complete_log_sq AS completeLogSq, complete_n AS completeN, imputed_ms AS imputedMs,
  legacy_mixed AS legacyMixed`;

/**
 * Additive v3 tables. `PRAGMA user_version` stays 2 so the previous release
 * can still open the file; every statement here is idempotent.
 */
export const STATUS_V3_SCHEMA = `
CREATE TABLE IF NOT EXISTS worker_load (
  worker TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  pid INTEGER NOT NULL,
  build_version TEXT NOT NULL,
  view_schema INTEGER NOT NULL,
  in_flight INTEGER NOT NULL DEFAULT 0,
  catalog_ready INTEGER NOT NULL DEFAULT 0,
  epoch TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS worker_load_updated ON worker_load (updated_at);

CREATE TABLE IF NOT EXISTS affinity_stat (
  minute INTEGER PRIMARY KEY,
  hits INTEGER NOT NULL DEFAULT 0,
  lookups INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS token_epochs (
  id TEXT PRIMARY KEY,
  since TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS token_totals (
  epoch TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  uncached_input INTEGER NOT NULL DEFAULT 0,
  cached_input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  complete INTEGER NOT NULL DEFAULT 0,
  seen_uncached INTEGER NOT NULL DEFAULT 0,
  seen_cached INTEGER NOT NULL DEFAULT 0,
  seen_output INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (epoch, provider, model)
);
CREATE INDEX IF NOT EXISTS token_totals_epoch ON token_totals (epoch);
CREATE INDEX IF NOT EXISTS perf_period_minute ON perf (period, minute);
`;

function writeEpochMetadata(db, id, since) {
  const write = db.prepare("INSERT OR REPLACE INTO metadata (name, value) VALUES (?, ?)");
  try {
    write.run("token_epoch", id);
    if (typeof since === "string" && since.length > 0) write.run("token_epoch_since", since);
  } finally {
    write.finalize();
  }
}

/**
 * Add the status-page v3 tables and perf columns to an existing v2 file.
 * Backfills the complete-only perf columns and the legacy token epoch. Safe to
 * run on every open; it never drops or renames a v2 table.
 */
export function migrateStatusV3(db, now = Date.now()) {
  const at = Number.isFinite(now) ? now : Date.now();
  db.exec(STATUS_V3_SCHEMA);

  const columns = new Set(
    db
      .query("PRAGMA table_info(perf)")
      .all()
      .map((row) => row.name),
  );
  const add = (name, ddl) => {
    if (!columns.has(name)) db.exec(`ALTER TABLE perf ADD COLUMN ${ddl}`);
  };
  add("complete_ms", "complete_ms REAL NOT NULL DEFAULT 0");
  add("complete_log", "complete_log REAL NOT NULL DEFAULT 0");
  add("complete_log_sq", "complete_log_sq REAL NOT NULL DEFAULT 0");
  add("complete_n", "complete_n INTEGER NOT NULL DEFAULT 0");
  add("imputed_ms", "imputed_ms REAL NOT NULL DEFAULT 0");
  add("legacy_mixed", "legacy_mixed INTEGER NOT NULL DEFAULT 0");

  db.exec(`UPDATE perf
    SET complete_ms = total_ms,
        complete_log = total_log,
        complete_log_sq = total_log_sq,
        complete_n = MAX(0, total_n - imputed_n)
    WHERE complete_n = 0 AND total_n > 0 AND imputed_n = 0`);
  db.exec(`UPDATE perf SET legacy_mixed = 1 WHERE imputed_n > 0 AND complete_n = 0`);

  const totalRows = Number(db.query("SELECT COUNT(*) AS n FROM totals").get()?.n ?? 0);
  const since = db.query("SELECT value FROM metadata WHERE name = 'since'").get()?.value ?? null;
  if (totalRows > 0 || since) {
    const sinceIso = typeof since === "string" && since.length > 0 ? since : new Date(at).toISOString();
    db.query("INSERT OR IGNORE INTO token_epochs (id, since, created_at) VALUES ('legacy', ?, ?)").run(sinceIso, at);
    db.query(`INSERT OR IGNORE INTO token_totals
      (epoch, provider, model, uncached_input, cached_input, output, complete,
       seen_uncached, seen_cached, seen_output, updated_at)
      SELECT 'legacy', provider, model, uncached_input, cached_input, output, complete,
             seen_uncached, seen_cached, seen_output, ?
      FROM totals`).run(at);
    db.query("INSERT OR IGNORE INTO metadata (name, value) VALUES ('token_epoch', 'legacy')").run();
    db.query("INSERT OR IGNORE INTO metadata (name, value) VALUES ('token_epoch_since', ?)").run(sinceIso);
  }
}

/**
 * Return the current token epoch, creating one on a fresh database. The
 * `legacy` epoch is adopted when the v2 totals were already backfilled.
 * @returns {{id: string, since: string|null}}
 */
export function ensureTokenEpoch(db, now = Date.now()) {
  const at = Number.isFinite(now) ? now : Date.now();
  const read = (name) => db.query("SELECT value FROM metadata WHERE name = ?").get(name)?.value ?? null;
  const current = read("token_epoch");
  if (current) {
    const row = db.query("SELECT id, since FROM token_epochs WHERE id = ?").get(current);
    if (row) return { id: row.id, since: row.since ?? null };
  }
  const legacy = db.query("SELECT id, since FROM token_epochs WHERE id = 'legacy'").get();
  if (legacy) {
    writeEpochMetadata(db, legacy.id, legacy.since);
    return { id: legacy.id, since: legacy.since ?? null };
  }
  const id = `epoch_${at}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const since = new Date(at).toISOString();
  db.query("INSERT OR IGNORE INTO token_epochs (id, since, created_at) VALUES (?, ?, ?)").run(id, since, at);
  writeEpochMetadata(db, id, since);
  return { id, since };
}

const REASON_RANKING = [
  [/auth|credential|token|billing|payment|ban|suspend|401|403/i, 3],
  [/quota|exhaust|rate|429|capacity|overload|congest/i, 2],
];

/**
 * Rank a cooldown reason. A stronger reason may shorten a cooldown. A weaker
 * reason may only extend it.
 */
export function reasonRank(reason) {
  if (reason === null || reason === undefined || reason === "") return 0;
  const text = String(reason);
  for (const [pattern, rank] of REASON_RANKING) if (pattern.test(text)) return rank;
  return 1;
}

/** Prepare all SQLite statements used by StateStore on one open database handle. */
export function prepareStatements(db) {
  return {
    ensureMeta: db.prepare("INSERT OR IGNORE INTO metadata (name, value) VALUES ('since', ?)"),
    reserve: db.prepare(
      `INSERT INTO capacity (unit, worker, held, updated_at)
       SELECT ?, ?, 1, ?
       WHERE (SELECT COALESCE(SUM(held), 0) FROM capacity WHERE unit = ?) < ?
       ON CONFLICT(unit, worker) DO UPDATE SET held = capacity.held + 1, updated_at = excluded.updated_at`,
    ),
    sumHeld: db.prepare("SELECT COALESCE(SUM(held), 0) AS held FROM capacity WHERE unit = ?"),
    allHeld: db.prepare("SELECT unit, SUM(held) AS held FROM capacity GROUP BY unit"),
    dropHeld: db.prepare("UPDATE capacity SET held = MAX(0, held - 1), updated_at = ? WHERE unit = ? AND worker = ?"),
    deleteEmpty: db.prepare("DELETE FROM capacity WHERE unit = ? AND worker = ? AND held <= 0"),
    touchHeld: db.prepare("UPDATE capacity SET updated_at = ? WHERE worker = ? AND held > 0"),
    reapHeld: db.prepare("DELETE FROM capacity WHERE worker <> ? AND updated_at < ?"),
    dropEmpty: db.prepare("DELETE FROM capacity WHERE held <= 0 AND updated_at < ?"),

    readHealth: db.prepare(`SELECT ${HEALTH_ROW} FROM health WHERE key = ?`),
    listHealth: db.prepare(`SELECT ${HEALTH_ROW}, updated_at AS updatedAt FROM health WHERE updated_at >= ?`),
    claimLease: db.prepare(
      `INSERT INTO health (
         key, state, until, reason, reason_rank, fencing_token, probe_lease_until, updated_at
       ) VALUES ($key, $alive, 0, NULL, 0, 1, $until, $now)
       ON CONFLICT(key) DO UPDATE SET
         fencing_token = health.fencing_token + 1,
         probe_lease_until = $until,
         updated_at = $now
       WHERE health.probe_lease_until <= $now
       RETURNING fencing_token`,
    ),
    writeHealth: db.prepare(
      `INSERT INTO health (key, state, until, reason, reason_rank, fencing_token, probe_lease_until, updated_at)
       VALUES ($key, $state, $until, $reason, $rank, 0, 0, $updatedAt)
       ON CONFLICT(key) DO UPDATE SET
         state = CASE
           WHEN excluded.state = 'busy' AND health.state = 'dead'
             AND (health.until = 0 OR health.until > excluded.updated_at)
             THEN 'dead'
           ELSE excluded.state END,
         until = CASE
           WHEN excluded.state = 'alive' THEN 0
           WHEN excluded.state = 'busy' AND health.state = 'dead'
             AND (health.until = 0 OR health.until > excluded.updated_at)
             THEN health.until
           WHEN excluded.until >=
             (CASE WHEN health.state = 'dead' AND health.until = 0
               THEN 9007199254740991 ELSE health.until END)
             THEN excluded.until
           WHEN excluded.reason_rank > health.reason_rank THEN excluded.until
           ELSE health.until END,
         reason = CASE
           WHEN excluded.state = 'alive' THEN NULL
           WHEN excluded.state = 'busy' AND health.state = 'dead'
             AND (health.until = 0 OR health.until > excluded.updated_at)
             THEN health.reason
           WHEN excluded.until >=
             (CASE WHEN health.state = 'dead' AND health.until = 0
               THEN 9007199254740991 ELSE health.until END)
             THEN excluded.reason
           WHEN excluded.reason_rank > health.reason_rank THEN excluded.reason
           ELSE health.reason END,
         reason_rank = CASE
           WHEN excluded.state = 'alive' THEN 0
           WHEN excluded.state = 'busy' AND health.state = 'dead'
             AND (health.until = 0 OR health.until > excluded.updated_at)
             THEN health.reason_rank
           WHEN excluded.until >=
             (CASE WHEN health.state = 'dead' AND health.until = 0
               THEN 9007199254740991 ELSE health.until END)
             THEN excluded.reason_rank
           WHEN excluded.reason_rank > health.reason_rank THEN excluded.reason_rank
           ELSE health.reason_rank END,
         updated_at = excluded.updated_at`,
    ),
    writeHealthFenced: db.prepare(
      `UPDATE health SET
         state = CASE
           WHEN $state = 'busy' AND health.state = 'dead'
             AND (health.until = 0 OR health.until > $updatedAt)
             THEN 'dead'
           ELSE $state END,
         until = CASE
           WHEN $state = 'alive' THEN 0
           WHEN $state = 'busy' AND health.state = 'dead'
             AND (health.until = 0 OR health.until > $updatedAt)
             THEN health.until
           WHEN $until >=
             (CASE WHEN health.state = 'dead' AND health.until = 0
               THEN 9007199254740991 ELSE health.until END)
             THEN $until
           WHEN $rank > health.reason_rank THEN $until
           ELSE health.until END,
         reason = CASE
           WHEN $state = 'alive' THEN NULL
           WHEN $state = 'busy' AND health.state = 'dead'
             AND (health.until = 0 OR health.until > $updatedAt)
             THEN health.reason
           WHEN $until >=
             (CASE WHEN health.state = 'dead' AND health.until = 0
               THEN 9007199254740991 ELSE health.until END)
             THEN $reason
           WHEN $rank > health.reason_rank THEN $reason
           ELSE health.reason END,
         reason_rank = CASE
           WHEN $state = 'alive' THEN 0
           WHEN $state = 'busy' AND health.state = 'dead'
             AND (health.until = 0 OR health.until > $updatedAt)
             THEN health.reason_rank
           WHEN $until >=
             (CASE WHEN health.state = 'dead' AND health.until = 0
               THEN 9007199254740991 ELSE health.until END)
             THEN $rank
           WHEN $rank > health.reason_rank THEN $rank
           ELSE health.reason_rank END,
         updated_at = $updatedAt
       WHERE key = $key AND fencing_token = $fence`,
    ),
    markAliveFenced: db.prepare(
      `UPDATE health SET state = 'alive', until = 0, reason = NULL, reason_rank = 0, updated_at = $updatedAt
       WHERE key = $key AND fencing_token = $fence`,
    ),
    pruneHealth: db.prepare("DELETE FROM health WHERE updated_at < ?"),

    upsertCooldown: db.prepare(
      `INSERT INTO account_cooldown (account, until, reason, reason_rank, updated_at)
       VALUES ($account, $until, $reason, $rank, $updatedAt)
       ON CONFLICT(account) DO UPDATE SET
         until = CASE
           WHEN excluded.until >= account_cooldown.until THEN excluded.until
           WHEN excluded.reason_rank > account_cooldown.reason_rank THEN excluded.until
           ELSE account_cooldown.until END,
         reason = CASE
           WHEN excluded.until >= account_cooldown.until THEN excluded.reason
           WHEN excluded.reason_rank > account_cooldown.reason_rank THEN excluded.reason
           ELSE account_cooldown.reason END,
         reason_rank = CASE
           WHEN excluded.until >= account_cooldown.until THEN excluded.reason_rank
           WHEN excluded.reason_rank > account_cooldown.reason_rank THEN excluded.reason_rank
           ELSE account_cooldown.reason_rank END,
         updated_at = excluded.updated_at`,
    ),
    selectCooldowns: db.prepare("SELECT account, until, reason FROM account_cooldown WHERE until > ?"),
    dropCooldowns: db.prepare("DELETE FROM account_cooldown WHERE until <= ?"),

    insertAdmission: db.prepare("INSERT INTO admission (unit, at, share) VALUES (?, ?, ?)"),
    thresholdAdmission: db.prepare(
      "SELECT share FROM admission WHERE unit = ? AND at > ? ORDER BY share DESC LIMIT 1 OFFSET ?",
    ),
    countAdmission: db.prepare("SELECT COUNT(*) AS n FROM admission WHERE unit = ? AND at > ?"),
    pruneAdmission: db.prepare("DELETE FROM admission WHERE at < ?"),

    upsertAffinity: db.prepare(
      `INSERT INTO affinity (digest, length, unit_key, expires_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(digest) DO UPDATE SET length = excluded.length, unit_key = excluded.unit_key,
         expires_at = excluded.expires_at
       WHERE affinity.unit_key = excluded.unit_key OR affinity.expires_at <= ?`,
    ),
    pruneAffinityExpired: db.prepare("DELETE FROM affinity WHERE expires_at <= ?"),
    pruneAffinityCount: db.prepare(
      `DELETE FROM affinity WHERE digest IN (
         SELECT digest FROM affinity ORDER BY expires_at ASC
         LIMIT (SELECT MAX(0, COUNT(*) - ?) FROM affinity))`,
    ),
    countAffinity: db.prepare("SELECT COUNT(*) AS n FROM affinity"),

    writePerf: db.prepare(PERF_WRITE),
    selectPerf: db.prepare(`SELECT ${PERF_V3_ROW} FROM perf WHERE period = ? AND minute >= ? ORDER BY minute`),
    prunePerf: db.prepare("DELETE FROM perf WHERE minute < ?"),
    writeHistory: db.prepare(
      `INSERT INTO perf_history (model, period, mean_log, weight, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(model, period) DO UPDATE SET mean_log = excluded.mean_log,
         weight = excluded.weight, updated_at = excluded.updated_at`,
    ),
    selectHistory: db.prepare(
      "SELECT model, mean_log AS meanLog, weight, updated_at AS updatedAt FROM perf_history WHERE period = ?",
    ),

    upsertSpeed: db.prepare(
      `INSERT INTO speed (model, worker, gram, rhs, weight, completed, censored, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(model, worker) DO UPDATE SET gram = excluded.gram, rhs = excluded.rhs,
         weight = excluded.weight, completed = excluded.completed, censored = excluded.censored,
         updated_at = excluded.updated_at`,
    ),
    selectSpeed: db.prepare(
      "SELECT model, worker, gram, rhs, weight, completed, censored, updated_at AS updatedAt FROM speed",
    ),
    pruneSpeed: db.prepare("DELETE FROM speed WHERE updated_at < ?"),

    upsertProof: db.prepare(
      `INSERT INTO proof (model, verified, until, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(model) DO UPDATE SET verified = MAX(proof.verified, excluded.verified),
         until = MAX(proof.until, excluded.until), updated_at = excluded.updated_at`,
    ),
    selectProof: db.prepare("SELECT model, verified, until FROM proof WHERE model = ? AND until > ?"),
    pruneProof: db.prepare("DELETE FROM proof WHERE until <= ?"),

    addTotals: db.prepare(
      `INSERT INTO totals (provider, model, uncached_input, cached_input, output, complete,
         seen_uncached, seen_cached, seen_output)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(provider, model) DO UPDATE SET
         uncached_input = totals.uncached_input + excluded.uncached_input,
         cached_input = totals.cached_input + excluded.cached_input,
         output = totals.output + excluded.output,
         complete = totals.complete + 1,
         seen_uncached = totals.seen_uncached + excluded.seen_uncached,
         seen_cached = totals.seen_cached + excluded.seen_cached,
         seen_output = totals.seen_output + excluded.seen_output`,
    ),
    addEpochTotals: db.prepare(
      `INSERT INTO token_totals (epoch, provider, model, uncached_input, cached_input,
         output, complete, seen_uncached, seen_cached, seen_output, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
       ON CONFLICT(epoch, provider, model) DO UPDATE SET
         uncached_input = token_totals.uncached_input + excluded.uncached_input,
         cached_input = token_totals.cached_input + excluded.cached_input,
         output = token_totals.output + excluded.output,
         complete = token_totals.complete + 1,
         seen_uncached = token_totals.seen_uncached + excluded.seen_uncached,
         seen_cached = token_totals.seen_cached + excluded.seen_cached,
         seen_output = token_totals.seen_output + excluded.seen_output,
         updated_at = excluded.updated_at`,
    ),
    selectTotals: db.prepare(
      `SELECT provider, model, uncached_input AS uncachedInput, cached_input AS cachedInput,
         output, complete, seen_uncached AS seenUncached, seen_cached AS seenCached,
         seen_output AS seenOutput FROM totals ORDER BY provider, model`,
    ),
    sumTotals: db.prepare(
      `SELECT COALESCE(SUM(uncached_input), 0) AS uncachedInput,
         COALESCE(SUM(cached_input), 0) AS cachedInput,
         COALESCE(SUM(output), 0) AS output,
         COALESCE(SUM(complete), 0) AS complete,
         COALESCE(SUM(seen_uncached), 0) AS seenUncached,
         COALESCE(SUM(seen_cached), 0) AS seenCached,
         COALESCE(SUM(seen_output), 0) AS seenOutput FROM totals`,
    ),
    clearTotals: db.prepare("DELETE FROM totals"),
    readMeta: db.prepare("SELECT value FROM metadata WHERE name = 'since'"),
    writeMeta: db.prepare("INSERT OR REPLACE INTO metadata (name, value) VALUES ('since', ?)"),

    readMetaName: db.prepare("SELECT value FROM metadata WHERE name = ?"),
    writeMetaName: db.prepare("INSERT OR REPLACE INTO metadata (name, value) VALUES (?, ?)"),
    readEpochRow: db.prepare("SELECT id, since FROM token_epochs WHERE id = ?"),
    insertEpoch: db.prepare("INSERT INTO token_epochs (id, since, created_at) VALUES (?, ?, ?)"),
    selectEpochTotals: db.prepare(
      `SELECT provider, model, uncached_input AS uncachedInput, cached_input AS cachedInput,
         output, complete, seen_uncached AS seenUncached, seen_cached AS seenCached,
         seen_output AS seenOutput, updated_at AS updatedAt
       FROM token_totals WHERE epoch = ? ORDER BY provider, model`,
    ),
    countTotals: db.prepare("SELECT COUNT(*) AS n FROM totals"),
    upsertAffinityStat: db.prepare(
      `INSERT INTO affinity_stat (minute, hits, lookups, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(minute) DO UPDATE SET
         hits = affinity_stat.hits + excluded.hits,
         lookups = affinity_stat.lookups + excluded.lookups,
         updated_at = excluded.updated_at`,
    ),
    writeWorkerLoad: db.prepare(
      `INSERT INTO worker_load (
         worker, host, pid, build_version, view_schema, in_flight, catalog_ready, epoch, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(worker) DO UPDATE SET
         host = excluded.host,
         pid = excluded.pid,
         build_version = excluded.build_version,
         view_schema = excluded.view_schema,
         in_flight = excluded.in_flight,
         catalog_ready = excluded.catalog_ready,
         epoch = excluded.epoch,
         updated_at = excluded.updated_at`,
    ),
    deleteWorkerLoad: db.prepare("DELETE FROM worker_load WHERE worker = ?"),
    pruneWorkerLoad: db.prepare("DELETE FROM worker_load WHERE updated_at < ?"),
    pruneAffinityStat: db.prepare("DELETE FROM affinity_stat WHERE minute < ?"),
    pruneTokenTotals: db.prepare("DELETE FROM token_totals WHERE updated_at < ? AND epoch <> ?"),
    pruneTokenEpochs: db.prepare(
      `DELETE FROM token_epochs WHERE created_at < ? AND id <> ?
       AND NOT EXISTS (SELECT 1 FROM token_totals WHERE token_totals.epoch = token_epochs.id)`,
    ),
    sumAffinity: db.prepare(
      `SELECT COALESCE(SUM(hits), 0) AS hits, COALESCE(SUM(lookups), 0) AS lookups
       FROM affinity_stat WHERE minute BETWEEN ? AND ?`,
    ),
    selectPerfRange: db.prepare(
      `SELECT ${PERF_V3_ROW} FROM perf
       WHERE minute BETWEEN ? AND ? AND (period = ? OR ? IS NULL)
       ORDER BY minute, model`,
    ),
    selectWorkerLoads: db.prepare(
      `SELECT worker, host, pid, build_version AS buildVersion, view_schema AS viewSchema,
         in_flight AS inFlight, catalog_ready AS catalogReady, epoch, updated_at AS updatedAt
       FROM worker_load WHERE updated_at >= ? ORDER BY worker`,
    ),
    selectCapacityRows: db.prepare(
      "SELECT unit, worker, held, updated_at AS updatedAt FROM capacity WHERE updated_at >= ? ORDER BY unit, worker",
    ),
    selectHealthRows: db.prepare(
      `SELECT ${HEALTH_ROW}, updated_at AS updatedAt FROM health
       WHERE updated_at >= ? ORDER BY updated_at DESC`,
    ),
    selectProofRows: db.prepare("SELECT model, verified, until FROM proof WHERE until > ?"),
  };
}
