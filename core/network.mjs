// 網路：記自己做過、答應過的事。
// 和記憶核心分開：用自己的 sqlite 檔，不走操作紀錄、不同步；多個程序可同時開同一個檔。
import { DatabaseSync } from './sqlite.mjs';
import { ulid } from './ids.mjs';

const ACTIONS = ['排隊', '開始', '完成', '失敗', '取消', '中斷'];
const OPEN_ACTIONS = ['排隊', '開始'];
const AUDIENCE_RE = /^(public|(person|group|role):.+)$/u; // 與記憶核心的可見範圍同一條規則
const DAY_MS = 24 * 3600e3;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events(
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, at TEXT NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, task TEXT NOT NULL, target TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '', person_id TEXT, person_name TEXT, person_uid TEXT,
  audience TEXT NOT NULL DEFAULT 'public', account TEXT NOT NULL DEFAULT '', ref TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS events_work ON events(work_id);
CREATE INDEX IF NOT EXISTS events_at ON events(at);
CREATE TABLE IF NOT EXISTS promises(
  id TEXT PRIMARY KEY, at TEXT NOT NULL, by TEXT NOT NULL,
  person_id TEXT, person_name TEXT, person_uid TEXT,
  task TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', source_id TEXT NOT NULL DEFAULT '',
  work_id TEXT NOT NULL DEFAULT '', audience TEXT NOT NULL DEFAULT 'public', summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '未完成', settled_at TEXT, reason TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS promises_work ON promises(work_id);
CREATE UNIQUE INDEX IF NOT EXISTS promises_one_open ON promises(task, target, COALESCE(person_id, 'n:' || COALESCE(person_name, ''))) WHERE status = '未完成';
`;

function checkAudience(a) {
  if (typeof a !== 'string' || !AUDIENCE_RE.test(a)) throw new Error(`未知的可見範圍：${a}`);
}
const marks = (list) => list.map(() => '?').join(',');
const personOf = (r) => ({ id: r.person_id ?? undefined, name: r.person_name ?? undefined, uid: r.person_uid ?? undefined });

function toEvent(r) {
  return {
    id: r.id, workId: r.work_id, at: r.at, actor: r.actor, action: r.action, task: r.task,
    target: r.target, summary: r.summary, person: personOf(r), audience: r.audience,
    account: r.account, ref: r.ref,
  };
}
function toPromise(r) {
  return {
    id: r.id, at: r.at, by: r.by, person: personOf(r), task: r.task, target: r.target,
    sourceId: r.source_id, workId: r.work_id, audience: r.audience, summary: r.summary,
    status: r.status, settledAt: r.settled_at, reason: r.reason,
  };
}

export function openNetwork({ dbPath, now = () => new Date(), staleMinutes = { default: 30 }, keepDays = 90 }) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(SCHEMA);
  // 只刪事件，承諾不刪
  db.prepare('DELETE FROM events WHERE at < ?').run(new Date(now().getTime() - keepDays * DAY_MS).toISOString());

  const iso = () => now().toISOString();

  function event({ actor, action, task, workId, person = {}, target = '', summary, audience = 'public', account = '', ref = '' }) {
    if (!ACTIONS.includes(action)) throw new Error(`未知的動作：${action}`);
    checkAudience(audience);
    if (!actor || !task) throw new Error('event 需要 actor 與 task');
    const id = ulid();
    const wid = workId || ulid();
    db.prepare(`INSERT INTO events(id, work_id, at, actor, action, task, target, summary, person_id, person_name, person_uid, audience, account, ref)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, wid, iso(), actor, action, task, target, summary ?? '',
      person.id ?? null, person.name ?? null, person.uid ?? null, audience, account, ref);
    return { id, workId: wid };
  }

  function begin(fields) {
    return event({ ...fields, action: '開始' }).workId;
  }

  function end(workId, action, { summary, ref } = {}) {
    const first = db.prepare('SELECT * FROM events WHERE work_id = ? ORDER BY at, id LIMIT 1').get(workId);
    if (!first) throw new Error(`找不到工作：${workId}`);
    return event({
      actor: first.actor, action, task: first.task, workId, target: first.target,
      person: personOf(first), summary: summary ?? first.summary, audience: first.audience,
      account: first.account, ref: ref ?? '',
    });
  }

  function inProgress({ audiences = ['public'] } = {}) {
    // 每個工作取最後一筆；最後一筆還是排隊／開始才算進行中
    const rows = db.prepare(`SELECT e.* FROM events e
      WHERE e.audience IN (${marks(audiences)})
        AND e.id = (SELECT id FROM events WHERE work_id = e.work_id ORDER BY at DESC, id DESC LIMIT 1)
        AND e.action IN (${marks(OPEN_ACTIONS)})
      ORDER BY e.at, e.id`).all(...audiences, ...OPEN_ACTIONS);
    const nowMs = now().getTime();
    return rows.map((r) => {
      const limit = staleMinutes[r.task] ?? staleMinutes.default ?? 30;
      return {
        workId: r.work_id, actor: r.actor, task: r.task, target: r.target, summary: r.summary,
        at: r.at, person: personOf(r), stale: nowMs - new Date(r.at).getTime() > limit * 60e3,
      };
    });
  }

  function recent({ audiences = ['public'], sinceMs = DAY_MS, limit = 50 } = {}) {
    const since = new Date(now().getTime() - sinceMs).toISOString();
    return db.prepare(`SELECT * FROM events WHERE audience IN (${marks(audiences)}) AND at >= ?
      ORDER BY at DESC, id DESC LIMIT ?`).all(...audiences, since, limit).map(toEvent);
  }

  function promise({ by, person = {}, task, target = '', sourceId = '', workId = '', audience = 'public', summary }) {
    checkAudience(audience);
    if (!by || !task) throw new Error('promise 需要 by 與 task');
    // 多個程序共用一個檔：檢查與寫入放在同一個立即交易裡，再加唯一索引當最後防線
    db.exec('BEGIN IMMEDIATE');
    try {
      const same = person.id != null
        ? db.prepare("SELECT id FROM promises WHERE status = '未完成' AND task = ? AND target = ? AND person_id = ? LIMIT 1").get(task, target, person.id)
        : db.prepare("SELECT id FROM promises WHERE status = '未完成' AND task = ? AND target = ? AND person_id IS NULL AND person_name IS ? LIMIT 1").get(task, target, person.name ?? null);
      if (same) { db.exec('COMMIT'); return { id: same.id, already: true }; }
      const id = ulid();
      db.prepare(`INSERT INTO promises(id, at, by, person_id, person_name, person_uid, task, target, source_id, work_id, audience, summary)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, iso(), by, person.id ?? null, person.name ?? null, person.uid ?? null,
        task, target, sourceId, workId, audience, summary ?? '');
      db.exec('COMMIT');
      return { id, already: false };
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }

  function settle({ id, workId } = {}, status, reason = '') {
    if (status !== '已完成' && status !== '放棄') throw new Error(`承諾狀態只能是已完成或放棄：${status}`);
    if (status === '放棄' && !reason) throw new Error('放棄承諾要寫原因');
    if (!id && !workId) throw new Error('settle 需要 id 或 workId');
    const row = id
      ? db.prepare("SELECT id FROM promises WHERE id = ? AND status = '未完成'").get(id)
      : db.prepare("SELECT id FROM promises WHERE work_id = ? AND status = '未完成' ORDER BY at, id LIMIT 1").get(workId);
    if (!row) throw new Error(`找不到未完成的承諾：${id || workId}`);
    db.prepare('UPDATE promises SET status = ?, settled_at = ?, reason = ? WHERE id = ?').run(status, iso(), reason, row.id);
  }

  function openPromises({ audiences = ['public'], person } = {}) {
    let sql = `SELECT * FROM promises WHERE status = '未完成' AND audience IN (${marks(audiences)})`;
    const args = [...audiences];
    if (person) {
      if (person.id != null) { sql += ' AND person_id = ?'; args.push(person.id); }
      else { sql += ' AND person_id IS NULL AND person_name IS ?'; args.push(person.name ?? null); }
    }
    return db.prepare(`${sql} ORDER BY at, id`).all(...args).map(toPromise);
  }

  function done({ task, target }) {
    const rows = db.prepare("SELECT * FROM events WHERE action = '完成' AND task = ? AND target = ? ORDER BY at DESC, id DESC").all(task, target);
    return { count: rows.length, last: rows.length ? toEvent(rows[0]) : null };
  }

  return { event, begin, end, inProgress, recent, promise, settle, openPromises, done, close: () => db.close() };
}
