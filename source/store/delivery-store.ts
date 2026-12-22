import { ENFORCES_POSIX_MODES } from '../platform.js';
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { RateClass, RateLimitPolicy } from '../config.js';
/**
 * Everything one atomic delivery reservation needs. The request carries the
 * pace class because classification is a Telegram question answered above this
 * layer (policy), while the ceilings and the interval are enforced here.
 */
export interface DeliveryReservationRequest {
  ownerId: string;
  now: number;
  rateClass: RateClass;
  limits: RateLimitPolicy;
  /** Numeric peer id of the recipient; null for a phone check, which has none yet. */
  peerId: string | null;
  /**
   * Config-side stop list, merged with `suppressed_recipients` inside the
   * transaction so both halves are checked against the same snapshot.
   */
  stopListedPeerIds?: ReadonlySet<string>;
}

export type DeliveryReservation =
  | { status: 'reserved'; attemptId: number; attemptedAt: number }
  | { status: 'wait'; waitMs: number; reason: 'account-rate' | 'in-flight' }
  | { status: 'blocked'; blockedUntil: number; reason: string }
  /** `account` is the ceiling every class shares; the rest are class ceilings. */
  | { status: 'daily-limit'; scope: 'account' | 'cold' | 'lookup' | 'settings'; limit: number }
  | { status: 'suppressed' };

/**
 * Outcome vocabulary of `action_log`, enforced by a CHECK constraint.
 *
 * `ok_unconfirmed` is its own value rather than a flavour of `error`: the
 * action reached Telegram and happened, only its confirmation never came back.
 * Filing that under `error` showed the owner a failure where his account had in
 * fact acted, which is the opposite of what a journal is for.
 */
export type ActionLogResult = 'ok' | 'ok_unconfirmed' | 'error' | 'blocked_by_stoplist' | 'blocked_by_limit';

/**
 * Spelled out once, because the CHECK constraint has to be identical in the
 * fresh-table statement and in the migration that rebuilds an older one.
 */
const ACTION_LOG_RESULTS: readonly ActionLogResult[] = ['ok', 'ok_unconfirmed', 'error', 'blocked_by_stoplist', 'blocked_by_limit'];

/**
 * Every pace class this build may write, spelled out for the same reason as the
 * results above: two tables carry it in a CHECK constraint, and stage 7 added
 * `lookup` to a vocabulary that two earlier builds had already frozen on disk,
 * and stage 8 added `settings` (folders and mute) the same way.
 */
const RATE_CLASSES: readonly RateClass[] = ['soft', 'cold', 'lookup', 'settings'];

const RATE_CLASS_CHECK = `CHECK (rate_class IS NULL OR rate_class IN (${quoted(RATE_CLASSES)}))`;

function quoted(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(', ');
}

/** True when a table definition already admits every value of a vocabulary. */
function admitsEvery(definition: string, values: readonly string[]): boolean {
  return values.every((value) => definition.includes(`'${value}'`));
}

const ACTION_LOG_COLUMNS = `
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        action TEXT NOT NULL,
        chat_id TEXT,
        chat_label TEXT,
        rate_class TEXT ${RATE_CLASS_CHECK},
        result TEXT NOT NULL CHECK (result IN (${quoted(ACTION_LOG_RESULTS)})),
        detail TEXT`;

const ACTION_LOG_FIELDS = 'id, owner_id, at, action, chat_id, chat_label, rate_class, result, detail';

// campaign_id/ordinal are written by no build since 4.0, which removed campaigns.
// They stay so that the attempts older builds recorded survive every migration
// unchanged. rate_class records which ceiling and which interval was consumed.
const DELIVERY_ATTEMPT_COLUMNS = `
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_id TEXT NOT NULL,
        campaign_id TEXT,
        ordinal INTEGER,
        peer_id TEXT,
        rate_class TEXT ${RATE_CLASS_CHECK},
        attempted_at INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        error TEXT`;

const DELIVERY_ATTEMPT_FIELDS = 'id, owner_id, campaign_id, ordinal, peer_id, rate_class, attempted_at, outcome, error';

export interface ActionLogEntry {
  ownerId: string;
  at: number;
  action: string;
  chatId: string | null;
  chatLabel: string | null;
  rateClass: RateClass | null;
  result: ActionLogResult;
  /** Already-serialized metadata; this layer never formats it. */
  detail: string | null;
}

export interface ActionLogRecord {
  id: number;
  owner_id: string;
  at: number;
  action: string;
  chat_id: string | null;
  chat_label: string | null;
  rate_class: RateClass | null;
  result: ActionLogResult;
  detail: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export interface GlobalDeliveryControl {
  nextAttemptAt: number;
  blockedUntil: number;
  blockReason: string | null;
  inFlightAttemptId: number | null;
  restartRequired: boolean;
  restartReason: string | null;
}

type ControlRow = {
  next_attempt_at: number;
  blocked_until: number;
  block_reason: string | null;
  in_flight_attempt_id: number | null;
  restart_required: number;
  restart_reason: string | null;
};

/**
 * The durable half of account safety: pacing, daily ceilings, hard stops, the
 * opt-out table and the owner's journal.
 *
 * The file is still called `campaigns.sqlite`, and a database written before
 * 4.0 may still hold `campaigns` and `campaign_jobs`. Both are left exactly as
 * they are: they are the owner's record of what was sent, and nothing reads,
 * resumes or deletes them any more.
 */
export class DeliveryStore {
  private readonly db: Database;

  constructor(databasePath: string) {
    const parent = dirname(databasePath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const parentStat = lstatSync(parent);
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
      throw new Error('State directory must be a real directory, not a symlink');
    }
    if (ENFORCES_POSIX_MODES && typeof process.getuid === 'function' && parentStat.uid !== process.getuid()) {
      throw new Error('State directory must be owned by the current user');
    }
    chmodSync(parent, 0o700);

    if (existsSync(databasePath)) {
      const databaseStat = lstatSync(databasePath);
      if (!databaseStat.isFile() || databaseStat.isSymbolicLink()) {
        throw new Error('State database must be a regular file, not a symlink');
      }
      if (ENFORCES_POSIX_MODES && typeof process.getuid === 'function' && databaseStat.uid !== process.getuid()) {
        throw new Error('State database must be owned by the current user');
      }
      if (ENFORCES_POSIX_MODES && (databaseStat.mode & 0o077) !== 0) {
        throw new Error('State database must not be accessible by group or other users');
      }
    }

    this.db = new Database(databasePath, { create: true, readwrite: true, strict: true });
    chmodSync(databasePath, 0o600);
    this.db.run('PRAGMA journal_mode = WAL');
    this.db.run('PRAGMA synchronous = FULL');
    this.db.run('PRAGMA foreign_keys = ON');
    this.db.run('PRAGMA busy_timeout = 5000');
    this.createSchema();
    this.recoverInterruptedWork();
  }

  private createSchema(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS suppressed_recipients (
        owner_id TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (owner_id, peer_id)
      ) STRICT
    `);
    this.db.run(`CREATE TABLE IF NOT EXISTS delivery_attempts (${DELIVERY_ATTEMPT_COLUMNS}\n      ) STRICT`);
    this.migrateDeliveryAttempts();
    this.migrateDeliveryAttemptRateClasses();
    // The owner-facing journal (DESIGN §9). Append-only is a database property,
    // not a convention of the code that writes it: see the triggers below.
    this.db.run(`CREATE TABLE IF NOT EXISTS action_log (${ACTION_LOG_COLUMNS}\n      ) STRICT`);
    this.migrateActionLogVocabulary();
    this.createActionLogTriggers();
    this.db.run(`
      CREATE TABLE IF NOT EXISTS delivery_control (
        owner_id TEXT PRIMARY KEY,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        blocked_until INTEGER NOT NULL DEFAULT 0,
        block_reason TEXT,
        in_flight_attempt_id INTEGER,
        restart_required INTEGER NOT NULL DEFAULT 0,
        restart_reason TEXT
      ) STRICT
    `);
    const controlColumns = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(delivery_control)').all().map((column) => column.name),
    );
    if (!controlColumns.has('restart_required')) {
      this.db.run('ALTER TABLE delivery_control ADD COLUMN restart_required INTEGER NOT NULL DEFAULT 0');
    }
    if (!controlColumns.has('restart_reason')) {
      this.db.run('ALTER TABLE delivery_control ADD COLUMN restart_reason TEXT');
    }
    this.db.run('CREATE INDEX IF NOT EXISTS idx_delivery_attempts_owner_time ON delivery_attempts(owner_id, attempted_at)');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_action_log_owner_time ON action_log(owner_id, at)');
  }

  /**
   * Upgrades a pre-stage-2 `delivery_attempts` in place. The old table required
   * a campaign for every attempt and knew no pace class; both have to be
   * relaxed, and SQLite can only do that by rebuilding the table.
   *
   * Historical rows keep `rate_class = NULL`: their class was never recorded and
   * inventing one would put a guess into a table the owner audits. A NULL row
   * still consumes the account-wide ceiling, just not the cold one, and the
   * 24-hour window retires the ambiguity within a day.
   */
  private migrateDeliveryAttempts(): void {
    const columns = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(delivery_attempts)').all().map((column) => column.name),
    );
    if (columns.size === 0 || columns.has('rate_class')) return;

    const migrate = this.db.transaction(() => {
      this.db.run('ALTER TABLE delivery_attempts RENAME TO delivery_attempts_pre_stage2');
      this.db.run(`CREATE TABLE delivery_attempts (${DELIVERY_ATTEMPT_COLUMNS}\n        ) STRICT`);
      this.db.run(`
        INSERT INTO delivery_attempts(${DELIVERY_ATTEMPT_FIELDS})
        SELECT id, owner_id, campaign_id, ordinal, NULL, NULL, attempted_at, outcome, error
        FROM delivery_attempts_pre_stage2
      `);
      // Dropping the old table also drops the indexes that followed the rename;
      // createSchema recreates them right after this migration returns.
      this.db.run('DROP TABLE delivery_attempts_pre_stage2');
    });
    migrate.immediate();
  }

  /**
   * Widens the pace-class vocabulary of a `delivery_attempts` written before
   * stage 7. Its CHECK constraint knows `soft` and `cold` only, and a table that
   * already exists keeps the constraint it was created with — so without this a
   * phone lookup would be refused by the very row that records it consuming the
   * budget, which is the one refusal that must never happen quietly.
   *
   * Historical rows are carried across untouched, ids included: the rebuild
   * widens what may be written next, it never edits what was written before.
   */
  private migrateDeliveryAttemptRateClasses(): void {
    const definition = this.db
      .query<{ sql: string | null }, []>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'delivery_attempts'")
      .get();
    if (!definition?.sql || admitsEvery(definition.sql, RATE_CLASSES)) return;

    const migrate = this.db.transaction(() => {
      this.db.run('ALTER TABLE delivery_attempts RENAME TO delivery_attempts_pre_migration');
      this.db.run(`CREATE TABLE delivery_attempts (${DELIVERY_ATTEMPT_COLUMNS}\n        ) STRICT`);
      this.db.run(`
        INSERT INTO delivery_attempts(${DELIVERY_ATTEMPT_FIELDS})
        SELECT ${DELIVERY_ATTEMPT_FIELDS} FROM delivery_attempts_pre_migration
      `);
      this.db.run('DROP TABLE delivery_attempts_pre_migration');
    });
    migrate.immediate();
  }

  /**
   * Widens the `result` and `rate_class` vocabularies of an `action_log`
   * written by an earlier build. `CREATE TABLE IF NOT EXISTS` leaves an existing
   * CHECK constraint alone, so without this an upgraded install would reject the
   * first press it could not confirm, or the first phone lookup — and reject it
   * inside the journal, which is the worst place for a write to fail.
   *
   * SQLite cannot alter a CHECK constraint, so the table is rebuilt. The
   * append-only triggers are dropped first and recreated afterwards: they guard
   * the owner's history against the code that writes it, and `DELETE` on the
   * renamed table would otherwise abort the migration. Every historical row is
   * carried across with its id — the rebuild widens what may be written next,
   * it never edits what was written before.
   */
  private migrateActionLogVocabulary(): void {
    const definition = this.db
      .query<{ sql: string | null }, []>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'action_log'")
      .get();
    if (!definition?.sql) return;
    if (admitsEvery(definition.sql, ACTION_LOG_RESULTS) && admitsEvery(definition.sql, RATE_CLASSES)) return;

    const migrate = this.db.transaction(() => {
      this.db.run('DROP TRIGGER IF EXISTS action_log_no_update');
      this.db.run('DROP TRIGGER IF EXISTS action_log_no_delete');
      this.db.run('ALTER TABLE action_log RENAME TO action_log_pre_migration');
      this.db.run(`CREATE TABLE action_log (${ACTION_LOG_COLUMNS}\n      ) STRICT`);
      this.db.run(`
        INSERT INTO action_log(${ACTION_LOG_FIELDS})
        SELECT ${ACTION_LOG_FIELDS} FROM action_log_pre_migration
      `);
      this.db.run('DROP TABLE action_log_pre_migration');
    });
    migrate.immediate();
  }

  private createActionLogTriggers(): void {
    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS action_log_no_update
      BEFORE UPDATE ON action_log
      BEGIN
        SELECT RAISE(ABORT, 'action_log is append-only: rows cannot be updated');
      END
    `);
    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS action_log_no_delete
      BEFORE DELETE ON action_log
      BEGIN
        SELECT RAISE(ABORT, 'action_log is append-only: rows cannot be deleted');
      END
    `);
  }

  private recoverInterruptedWork(): void {
    const recover = this.db.transaction(() => {
      this.db.run(
        `UPDATE delivery_attempts
         SET outcome = 'ambiguous', error = COALESCE(error, 'Process stopped while delivery outcome was unknown')
         WHERE outcome = 'sending'`,
      );
      this.db.run(
        `UPDATE delivery_control
         SET in_flight_attempt_id = NULL, restart_required = 0, restart_reason = NULL`,
      );
    });
    recover.immediate();
  }

  /**
   * The single immediate transaction every Telegram delivery goes through.
   * It atomically rechecks the stop list, the account-wide hard stops, the pace
   * interval and the two daily ceilings, and reserves the attempt.
   *
   * The caller must issue the Telegram request with no `await` between this
   * call and the send: `in_flight_attempt_id` is what makes a double delivery
   * impossible, and it is only meaningful while nothing else can interleave.
   */
  reserveDelivery(request: DeliveryReservationRequest): DeliveryReservation {
    const { ownerId, now, rateClass, limits, peerId } = request;
    const reserve = this.db.transaction((): DeliveryReservation => {
      if (peerId !== null && this.isStopped(ownerId, peerId, request.stopListedPeerIds)) {
        return { status: 'suppressed' };
      }

      const control = this.db.query<ControlRow, [string]>(
        `SELECT next_attempt_at, blocked_until, block_reason, in_flight_attempt_id,
                restart_required, restart_reason
         FROM delivery_control WHERE owner_id = ?`,
      ).get(ownerId);
      if (control?.restart_required === 1) {
        return {
          status: 'blocked',
          blockedUntil: Number.MAX_SAFE_INTEGER,
          reason: control.restart_reason || 'Telegram MCP restart is required after an ambiguous delivery',
        };
      }
      if (control && control.blocked_until > now) {
        return {
          status: 'blocked',
          blockedUntil: control.blocked_until,
          reason: control.block_reason || 'Telegram account delivery is temporarily blocked',
        };
      }
      if (control?.in_flight_attempt_id !== null && control?.in_flight_attempt_id !== undefined) {
        return { status: 'wait', waitMs: 100, reason: 'in-flight' };
      }

      // One account-wide interval, already carrying the class of whatever was
      // sent last.
      const earliestAttempt = control?.next_attempt_at ?? 0;
      if (earliestAttempt > now) {
        return { status: 'wait', waitMs: Math.max(1, earliestAttempt - now), reason: 'account-rate' };
      }

      // Two counters, and anything that is not `soft` increases both: its own
      // ceiling and the account-wide one (DESIGN §5.2). A phone lookup counts
      // here like a delivery does — it is the request Telegram punishes hardest.
      const since = now - DAY_MS;
      const attempted = this.db.query<{ count: number }, [string, number]>(
        'SELECT COUNT(*) AS count FROM delivery_attempts WHERE owner_id = ? AND attempted_at >= ?',
      ).get(ownerId, since)?.count ?? 0;
      if (attempted >= limits.soft.dailyMax) {
        return { status: 'daily-limit', scope: 'account', limit: limits.soft.dailyMax };
      }
      if (rateClass !== 'soft') {
        const used = this.db.query<{ count: number }, [string, number, string]>(
          `SELECT COUNT(*) AS count FROM delivery_attempts
           WHERE owner_id = ? AND attempted_at >= ? AND rate_class = ?`,
        ).get(ownerId, since, rateClass)?.count ?? 0;
        if (used >= limits[rateClass].dailyMax) {
          return { status: 'daily-limit', scope: rateClass, limit: limits[rateClass].dailyMax };
        }
      }

      const attempt = this.db.run(
        `INSERT INTO delivery_attempts(owner_id, peer_id, rate_class, attempted_at, outcome)
         VALUES (?, ?, ?, ?, 'sending')`,
        [ownerId, peerId, rateClass, now],
      );
      const attemptId = Number(attempt.lastInsertRowid);
      this.db.run(
        `INSERT INTO delivery_control(
           owner_id, next_attempt_at, blocked_until, block_reason, in_flight_attempt_id
         ) VALUES (?, ?, 0, NULL, ?)
         ON CONFLICT(owner_id) DO UPDATE SET
           next_attempt_at = excluded.next_attempt_at,
           blocked_until = 0,
           block_reason = NULL,
           in_flight_attempt_id = excluded.in_flight_attempt_id`,
        [ownerId, now + limits[rateClass].minIntervalMs, attemptId],
      );
      return { status: 'reserved', attemptId, attemptedAt: now };
    });
    return reserve.immediate();
  }

  markSent(attemptId: number): void {
    this.settleAttempt(attemptId, 'sent', null);
  }

  /** Telegram definitively refused the request, so nothing was delivered. */
  markFailed(attemptId: number, error: string): void {
    this.settleAttempt(attemptId, 'failed', error);
  }

  private settleAttempt(attemptId: number, outcome: string, error: string | null): void {
    const finish = this.db.transaction(() => {
      this.db.run(
        `UPDATE delivery_attempts SET outcome = ?, error = ? WHERE id = ? AND outcome = 'sending'`,
        [outcome, error === null ? null : error.slice(0, 500), attemptId],
      );
      this.db.run(
        'UPDATE delivery_control SET in_flight_attempt_id = NULL WHERE in_flight_attempt_id = ?',
        [attemptId],
      );
    });
    finish.immediate();
  }

  /**
   * Settles an attempt that carried no message of its own:
   * a phone check. The outcome records what the check answered and never who it
   * found — a display name is somebody else's data (DESIGN §9).
   */
  markLookupOutcome(attemptId: number, outcome: 'resolved' | 'absent' | 'failed', error: string | null): void {
    this.settleAttempt(attemptId, outcome, error);
  }

  /**
   * Settles an attempt that changed a folder or a mute setting. Like a lookup it
   * carried no message; unlike a send, an unknown failure leaves
   * nothing half-delivered, so it never needs a restart to clear.
   */
  markSettingOutcome(attemptId: number, outcome: 'applied' | 'failed', error: string | null): void {
    this.settleAttempt(attemptId, outcome, error);
  }

  applyFloodWait(
    ownerId: string,
    attemptId: number,
    error: string,
    blockedUntil: number,
  ): void {
    const reason = `Telegram FLOOD_WAIT is active until ${new Date(blockedUntil).toISOString()}`;
    const pause = this.db.transaction(() => {
      this.db.run(
        `UPDATE delivery_attempts SET outcome = 'flood_wait', error = ?
         WHERE id = ? AND outcome = 'sending'`,
        [error.slice(0, 500), attemptId],
      );
      this.db.run(
        `INSERT INTO delivery_control(
           owner_id, next_attempt_at, blocked_until, block_reason, in_flight_attempt_id
         ) VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(owner_id) DO UPDATE SET
           next_attempt_at = MAX(delivery_control.next_attempt_at, excluded.next_attempt_at),
           blocked_until = MAX(delivery_control.blocked_until, excluded.blocked_until),
           block_reason = excluded.block_reason,
           in_flight_attempt_id = NULL`,
        [ownerId, blockedUntil, blockedUntil, reason],
      );
    });
    pause.immediate();
  }

  applyGlobalFloodWait(ownerId: string, error: string, blockedUntil: number): void {
    const reason = `Telegram FLOOD_WAIT is active until ${new Date(blockedUntil).toISOString()}`;
    const pause = this.db.transaction(() => {
      this.db.run(
        `INSERT INTO delivery_control(
           owner_id, next_attempt_at, blocked_until, block_reason, in_flight_attempt_id
         ) VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(owner_id) DO UPDATE SET
           next_attempt_at = MAX(delivery_control.next_attempt_at, excluded.next_attempt_at),
           blocked_until = MAX(delivery_control.blocked_until, excluded.blocked_until),
           block_reason = excluded.block_reason`,
        [ownerId, blockedUntil, blockedUntil, `${reason}: ${error.slice(0, 300)}`],
      );
    });
    pause.immediate();
  }

  applyAmbiguousGlobalStop(
    ownerId: string,
    attemptId: number,
    error: string,
  ): void {
    const reason = 'An in-flight Telegram delivery has an ambiguous outcome; restart Telegram MCP before any new authorization';
    const pause = this.db.transaction(() => {
      this.db.run(
        `UPDATE delivery_attempts SET outcome = 'ambiguous', error = ?
         WHERE id = ? AND outcome = 'sending'`,
        [error.slice(0, 500), attemptId],
      );
      this.db.run(
        `INSERT INTO delivery_control(
           owner_id, next_attempt_at, blocked_until, block_reason,
           in_flight_attempt_id, restart_required, restart_reason
         ) VALUES (?, 0, 0, NULL, NULL, 1, ?)
         ON CONFLICT(owner_id) DO UPDATE SET
           in_flight_attempt_id = NULL,
           restart_required = 1,
           restart_reason = excluded.restart_reason`,
        [ownerId, reason],
      );
    });
    pause.immediate();
  }

  /**
   * The effective stop list: the owner-maintained one from config.json, passed
   * in by the policy layer, united with the durable `suppressed_recipients`
   * table. Neither half can be extended by a tool.
   */
  isStopped(ownerId: string, peerId: string, configuredPeerIds?: ReadonlySet<string>): boolean {
    if (configuredPeerIds?.has(peerId)) return true;
    return this.isSuppressed(ownerId, peerId);
  }

  isSuppressed(ownerId: string, peerId: string): boolean {
    return Boolean(
      this.db
        .query<{ value: number }, [string, string]>(
          'SELECT 1 AS value FROM suppressed_recipients WHERE owner_id = ? AND peer_id = ?',
        )
        .get(ownerId, peerId),
    );
  }

  /**
   * Writes a row into `suppressed_recipients`. No tool reaches this:
   * the owner maintains his stop list in config.json by hand. The rows that already exist keep being
   * honoured by `isStopped`, so the table stays and so does the only way to
   * add to it — the owner, with a SQLite client.
   */
  suppress(ownerId: string, peerId: string, reason: string): void {
    this.db.run(
      `INSERT INTO suppressed_recipients(owner_id, peer_id, reason, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(owner_id, peer_id) DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at`,
      [ownerId, peerId, reason.slice(0, 500), Date.now()],
    );
  }

  countAttemptedSince(timestamp: number, ownerId?: string, rateClass?: RateClass): number {
    if (ownerId && rateClass) {
      return this.db.query<{ count: number }, [string, number, string]>(
        `SELECT COUNT(*) AS count FROM delivery_attempts
         WHERE owner_id = ? AND attempted_at >= ? AND rate_class = ?`,
      ).get(ownerId, timestamp, rateClass)?.count ?? 0;
    }
    if (ownerId) {
      return this.db.query<{ count: number }, [string, number]>(
        'SELECT COUNT(*) AS count FROM delivery_attempts WHERE owner_id = ? AND attempted_at >= ?',
      ).get(ownerId, timestamp)?.count ?? 0;
    }
    return this.db.query<{ count: number }, [number]>(
      'SELECT COUNT(*) AS count FROM delivery_attempts WHERE attempted_at >= ?',
    ).get(timestamp)?.count ?? 0;
  }

  /**
   * Appends one owner-facing journal row. There is deliberately no update or
   * delete counterpart: the two triggers on `action_log` reject both.
   */
  appendAction(entry: ActionLogEntry): number {
    const inserted = this.db.run(
      `INSERT INTO action_log(owner_id, at, action, chat_id, chat_label, rate_class, result, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.ownerId,
        entry.at,
        entry.action,
        entry.chatId,
        entry.chatLabel,
        entry.rateClass,
        entry.result,
        entry.detail,
      ],
    );
    return Number(inserted.lastInsertRowid);
  }

  getRecentActions(ownerId: string, limit = 50): ActionLogRecord[] {
    const bounded = Math.max(1, Math.min(Math.trunc(limit), 500));
    return this.db.query<ActionLogRecord, [string, number]>(
      `SELECT id, owner_id, at, action, chat_id, chat_label, rate_class, result, detail
       FROM action_log WHERE owner_id = ? ORDER BY id DESC LIMIT ?`,
    ).all(ownerId, bounded);
  }

  countActions(ownerId: string): number {
    return this.db.query<{ count: number }, [string]>(
      'SELECT COUNT(*) AS count FROM action_log WHERE owner_id = ?',
    ).get(ownerId)?.count ?? 0;
  }

  getGlobalDeliveryControl(ownerId: string): GlobalDeliveryControl {
    const row = this.db.query<ControlRow, [string]>(
      `SELECT next_attempt_at, blocked_until, block_reason, in_flight_attempt_id,
              restart_required, restart_reason
       FROM delivery_control WHERE owner_id = ?`,
    ).get(ownerId);
    return {
      nextAttemptAt: row?.next_attempt_at ?? 0,
      blockedUntil: row?.blocked_until ?? 0,
      blockReason: row?.block_reason ?? null,
      inFlightAttemptId: row?.in_flight_attempt_id ?? null,
      restartRequired: row?.restart_required === 1,
      restartReason: row?.restart_reason ?? null,
    };
  }

  integrityCheck(): string {
    const row = this.db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get();
    return row?.integrity_check ?? 'unknown';
  }

  close(): void {
    this.db.close();
  }
}
