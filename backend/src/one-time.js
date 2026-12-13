// One-time schedules: hold given setpoints on buildings / thermostats from a start to an end time.
// The API's once-a-minute timer (runOneTimeSchedules) puts a manual hold, ending at the end time, on each target when it
// starts, and deletes the schedule once it has ended. The hub also gets upcoming ones in its config and starts them
// itself if it can't reach the cloud at the time (hub/thermohub_hub/engine.py _one_times).
// Outside systems tag their entries with externalRef (unique per business) to find, update and delete them.
import { HttpError, newId, parse } from './util.js';
import * as P from './perm.js';
import { all, auditStmt, bumpStmt, getBuilding, getThermostat } from './user-api.js';

const MAX_DAYS = 31;
const MAX_RECOVERY_MIN = 120;  // "be at temperature by start" starts at most this early
const WHO = 'One-time schedule';

export const oneTimeOut = r => ({
  id: r.id, businessId: r.business_id, name: r.name, heat: r.heat, cool: r.cool, start: r.start_ts, end: r.end_ts,
  buildingIds: JSON.parse(r.building_ids || '[]'), thermostatIds: JSON.parse(r.thermostat_ids || '[]'),
  externalRef: r.external_ref || null, recover: !!r.recover, started: !!r.started, createdBy: r.created_by,
});

async function getOneTime(env, id) {
  const r = await env.DB.prepare('SELECT * FROM one_time_schedules WHERE id = ?').bind(id).first();
  if (!r) throw new HttpError(404, 'One-time schedule not found (it may have ended).');
  return r;
}

const byRef = (env, bizId, ref) =>
  env.DB.prepare('SELECT * FROM one_time_schedules WHERE business_id = ? AND external_ref = ?').bind(bizId, ref).first();

// The business a request is about: given, or the caller's own.
function businessFor(user, id) {
  const bizId = String(id || user.businessId || '');
  if (!bizId) throw new HttpError(400, 'Give the businessId.');
  if (!P.canViewBusiness(user, bizId)) throw new HttpError(403, 'No access to that business.');
  return bizId;
}

// Epoch milliseconds, or ISO 8601 with a time zone (Z or ±hh:mm).
function time(v, what) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(v)) return Date.parse(v);
  throw new HttpError(400, `Give the ${what} as epoch milliseconds or ISO 8601 with a time zone, e.g. 2026-11-08T08:00:00-06:00.`);
}

function cleanRef(v) {
  if (v == null || v === '') return null;
  const ref = String(v).trim();
  if (!ref || ref.length > 200) throw new HttpError(400, 'externalRef must be 1–200 characters.');
  return ref;
}

// Checks the request and that the user can control every target. `old` (on update) supplies fields left out.
async function clean(env, user, bizId, body, old = null) {
  const name = String(body.name || '').trim().slice(0, 120);
  if (!name) throw new HttpError(400, 'Give the one-time schedule a name.');
  const heat = Number(body.heat), cool = Number(body.cool);
  if (!(heat >= 45 && heat <= 90 && cool >= 50 && cool <= 95)) throw new HttpError(400, 'Setpoints must be between 45° and 95°.');
  if (cool - heat < 2) throw new HttpError(400, 'Cool setpoint must be at least 2° above heat setpoint.');
  const start = time(body.start, 'start'), end = time(body.end, 'end');
  if (end <= start) throw new HttpError(400, 'The end must be after the start.');
  if (end <= Date.now()) throw new HttpError(400, 'The end must be in the future.');
  if (end - start > MAX_DAYS * 86400000) throw new HttpError(400, `A one-time schedule can last up to ${MAX_DAYS} days.`);
  const externalRef = body.externalRef === undefined ? (old ? old.external_ref : null) : cleanRef(body.externalRef);
  const recover = body.recover === undefined ? !!(old && old.recover) : !!body.recover;

  const ids = v => [...new Set(Array.isArray(v) ? v.map(String) : [])].slice(0, 500);
  const buildingIds = ids(body.buildingIds), thermostatIds = ids(body.thermostatIds);
  if (!buildingIds.length && !thermostatIds.length) throw new HttpError(400, 'Choose at least one building or thermostat.');
  for (const id of buildingIds) {
    const b = await getBuilding(env, id);
    if (b.businessId !== bizId) throw new HttpError(400, 'Building belongs to another business.');
    if (!P.canControl(user, b)) throw new HttpError(403, `You do not have permission to control ${b.name}.`);
  }
  for (const id of thermostatIds) {
    const t = await getThermostat(env, id);
    if (t.row.business_id !== bizId) throw new HttpError(400, 'Thermostat belongs to another business.');
    if (!t.building || !P.canControl(user, t.building)) throw new HttpError(403, `You do not have permission to control ${t.label}.`);
  }
  return { name, heat, cool, start, end, buildingIds, thermostatIds, externalRef, recover };
}

// Editing or cancelling needs control of every target.
async function requireControlAll(env, user, r) {
  const o = oneTimeOut(r);
  for (const id of o.buildingIds) {
    if (!P.canControl(user, await getBuilding(env, id))) throw new HttpError(403, 'No permission to change this one-time schedule.');
  }
  for (const id of o.thermostatIds) {
    const t = await getThermostat(env, id).catch(() => null);
    if (t && !(t.building && P.canControl(user, t.building))) throw new HttpError(403, 'No permission to change this one-time schedule.');
  }
}

// The thermostats a schedule covers right now (a building's thermostats are looked up at the time).
async function targets(env, r) {
  const o = oneTimeOut(r);
  return all(env, `SELECT * FROM thermostats WHERE business_id = ? AND disabled = 0 AND (id IN (${o.thermostatIds.map(() => '?').join(',')})
    OR building_id IN (${o.buildingIds.map(() => '?').join(',')}))`, r.business_id, ...o.thermostatIds, ...o.buildingIds);
}

// Minutes a thermostat needs to reach the setpoints from its last reading, at its learned rate.
function recoveryMinutes(t, heat, cool) {
  const s = parse(t.state) || {};
  const rates = s.rates || { cool: 4, heat: 5 };
  if (t.mode === 'off' || s.temp == null) return 0;
  let deg = 0, rate = 1;
  if (s.temp > cool && t.mode !== 'heat') { deg = s.temp - cool; rate = rates.cool; }
  else if (s.temp < heat && t.mode !== 'cool') { deg = heat - s.temp; rate = rates.heat; }
  return Math.min(MAX_RECOVERY_MIN, Math.ceil(deg / rate * 60));
}

// Starts it when due: at the start time, or earlier with recover (when the slowest target needs it). An early start
// waits while a target is still held by another one-time schedule, so it doesn't cut a running booking short.
async function startIfDue(env, r, now) {
  if (r.started || r.end_ts <= now) return false;
  if (now < r.start_ts) {
    if (!r.recover || now < r.start_ts - MAX_RECOVERY_MIN * 60000) return false;
    const ts = await targets(env, r);
    const lead = Math.max(0, ...ts.map(t => recoveryMinutes(t, r.heat, r.cool)));
    if (now < r.start_ts - lead * 60000) return false;
    if (ts.some(t => { const h = parse(t.hold); return h && h.oneTimeId && h.oneTimeId !== r.id && h.until > now; })) return false;
    await start(env, r, ts, Math.round((r.start_ts - now) / 60000));
    return true;
  }
  await start(env, r, await targets(env, r), 0);
  return true;
}

// Puts the schedule's hold on each target.
async function start(env, r, ts, earlyMin) {
  const hold = JSON.stringify({ type: 'manual', heat: r.heat, cool: r.cool, until: r.end_ts, by: `One-time: ${r.name}`, oneTimeId: r.id });
  const n = ts.length;
  await env.DB.batch([
    ...ts.map(t => env.DB.prepare('UPDATE thermostats SET hold = ?, hold_seq = hold_seq + 1 WHERE id = ?').bind(hold, t.id)),
    env.DB.prepare('UPDATE one_time_schedules SET started = 1 WHERE id = ?').bind(r.id),
    bumpStmt(env, r.business_id),
    auditStmt(env, r.business_id, WHO, `"${r.name}" started on ${n} thermostat${n === 1 ? '' : 's'} (${r.heat}°–${r.cool}°)`
      + (earlyMin > 0 ? `, ${earlyMin} min early to be ready on time` : '')),
  ]);
}

const releaseStmt = (env, r) => env.DB.prepare(`UPDATE thermostats SET hold = NULL, hold_seq = hold_seq + 1
  WHERE business_id = ? AND json_extract(hold, '$.oneTimeId') = ?`).bind(r.business_id, r.id);

// ---------- dashboard / API ----------
// ?business= (platform admins), ?thermostat= (ones covering it), ?externalRef=
export async function listOneTime({ env, user, url }) {
  const q = k => url.searchParams.get(k);
  const bizId = businessFor(user, q('business'));
  const [rows, bRows] = await Promise.all([
    all(env, 'SELECT * FROM one_time_schedules WHERE business_id = ? AND end_ts > ? ORDER BY start_ts', bizId, Date.now()),
    all(env, 'SELECT * FROM buildings WHERE business_id = ?', bizId),
  ]);
  const visible = new Set(bRows.filter(b => P.canViewBuilding(user, { id: b.id, businessId: b.business_id })).map(b => b.id));
  const tRows = await all(env, 'SELECT id, building_id FROM thermostats WHERE business_id = ?', bizId);
  const bldOf = new Map(tRows.map(t => [t.id, t.building_id]));
  const one = q('thermostat'), ref = q('externalRef');
  return {
    oneTimeSchedules: rows.map(oneTimeOut).filter(o =>
      (o.buildingIds.some(id => visible.has(id)) || o.thermostatIds.some(id => visible.has(bldOf.get(id))))
      && (!one || o.thermostatIds.includes(one) || o.buildingIds.includes(bldOf.get(one)))
      && (!ref || o.externalRef === ref)),
  };
}

async function insert(env, user, bizId, o) {
  if (o.externalRef && await byRef(env, bizId, o.externalRef)) {
    throw new HttpError(409, `A one-time schedule with externalRef "${o.externalRef}" already exists. Update it instead.`);
  }
  const id = newId('ots');
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO one_time_schedules (id, business_id, name, heat, cool, start_ts, end_ts, building_ids, thermostat_ids,
      external_ref, recover, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, bizId, o.name,
      o.heat, o.cool, o.start, o.end, JSON.stringify(o.buildingIds), JSON.stringify(o.thermostatIds), o.externalRef,
      o.recover ? 1 : 0, user.name, Date.now()),
    bumpStmt(env, bizId),  // the hub keeps upcoming ones, so they start even if it's offline then
    auditStmt(env, bizId, user.name, `Created one-time schedule "${o.name}"`),
  ]);
  await startIfDue(env, await getOneTime(env, id), Date.now());
  return id;
}

// Changes it, even while running (e.g. a booking moved): its holds come off and it starts again when due.
async function change(env, user, r, o) {
  if (o.externalRef && o.externalRef !== r.external_ref && await byRef(env, r.business_id, o.externalRef)) {
    throw new HttpError(409, `Another one-time schedule already has externalRef "${o.externalRef}".`);
  }
  await env.DB.batch([
    ...(r.started ? [releaseStmt(env, r)] : []),
    bumpStmt(env, r.business_id),
    env.DB.prepare(`UPDATE one_time_schedules SET name = ?, heat = ?, cool = ?, start_ts = ?, end_ts = ?, building_ids = ?,
      thermostat_ids = ?, external_ref = ?, recover = ?, started = 0 WHERE id = ?`).bind(o.name, o.heat, o.cool, o.start, o.end,
      JSON.stringify(o.buildingIds), JSON.stringify(o.thermostatIds), o.externalRef, o.recover ? 1 : 0, r.id),
    auditStmt(env, r.business_id, user.name, `Updated one-time schedule "${o.name}"`),
  ]);
  await startIfDue(env, await getOneTime(env, r.id), Date.now());
}

async function remove(env, user, r) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM one_time_schedules WHERE id = ?').bind(r.id),
    ...(r.started ? [releaseStmt(env, r)] : []),
    bumpStmt(env, r.business_id),
    auditStmt(env, r.business_id, user.name, r.started
      ? `Ended one-time schedule "${r.name}" early; its thermostats are back on schedule` : `Deleted one-time schedule "${r.name}"`),
  ]);
}

export async function createOneTime({ env, user, body }) {
  const bizId = businessFor(user, body.businessId);
  return { id: await insert(env, user, bizId, await clean(env, user, bizId, body)) };
}

export async function updateOneTime({ env, user, params: [id], body }) {
  const r = await getOneTime(env, id);
  await requireControlAll(env, user, r);
  await change(env, user, r, await clean(env, user, r.business_id, body, r));
}

// Deletes it; if running, its thermostats go back to their schedule.
export async function deleteOneTime({ env, user, params: [id] }) {
  const r = await getOneTime(env, id);
  await requireControlAll(env, user, r);
  await remove(env, user, r);
}

// By the caller's own reference: PUT creates or updates (never a duplicate), DELETE removes.
export async function putOneTimeByRef({ env, user, params: [ref], body }) {
  const bizId = businessFor(user, body.businessId);
  const externalRef = cleanRef(decodeURIComponent(ref));
  const r = await byRef(env, bizId, externalRef);
  if (!r) return { id: await insert(env, user, bizId, await clean(env, user, bizId, { ...body, externalRef })), created: true };
  await requireControlAll(env, user, r);
  await change(env, user, r, await clean(env, user, bizId, { ...body, externalRef }, r));
  return { id: r.id, created: false };
}

export async function deleteOneTimeByRef({ env, user, url, params: [ref] }) {
  const bizId = businessFor(user, url.searchParams.get('business'));
  const r = await byRef(env, bizId, cleanRef(decodeURIComponent(ref)));
  if (!r) throw new HttpError(404, 'No one-time schedule with that externalRef (it may have ended).');
  await requireControlAll(env, user, r);
  await remove(env, user, r);
}

// ---------- timer (every minute) ----------
export async function runOneTimeSchedules(env) {
  const now = Date.now();
  const ended = await all(env, 'SELECT * FROM one_time_schedules WHERE end_ts <= ?', now);
  for (const r of ended) {
    // Its holds end on their own at the end time. A still-running schedule on the same thermostats had its holds
    // replaced by this one's, so put that one's back on.
    const done = new Set(r.started ? (await targets(env, r)).map(t => t.id) : []);
    const others = done.size ? await all(env, 'SELECT * FROM one_time_schedules WHERE business_id = ? AND started = 1 AND end_ts > ? AND id != ?',
      r.business_id, now, r.id) : [];
    const stmts = [];
    for (const o of others) {
      if ((await targets(env, o)).some(t => done.has(t.id))) {
        stmts.push(env.DB.prepare('UPDATE one_time_schedules SET started = 0 WHERE id = ?').bind(o.id));
      }
    }
    stmts.push(env.DB.prepare('DELETE FROM one_time_schedules WHERE id = ?').bind(r.id),
      auditStmt(env, r.business_id, WHO, r.started ? `"${r.name}" ended; back on schedule` : `"${r.name}" ended`));
    await env.DB.batch(stmts);
  }
  const due = await all(env, `SELECT * FROM one_time_schedules WHERE started = 0 AND end_ts > ?
    AND (start_ts <= ? OR (recover = 1 AND start_ts <= ?)) ORDER BY start_ts`, now, now, now + MAX_RECOVERY_MIN * 60000);
  for (const r of due) await startIfDue(env, r, now);
}
