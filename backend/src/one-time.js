// One-time schedules: hold given setpoints on buildings / thermostats from a start to an end time.
// The API's once-a-minute timer (runOneTimeSchedules) puts a manual hold, ending at the end time, on each target when it
// starts, and deletes the schedule once it has ended. The hub needs nothing new: it already runs holds.
import { HttpError, newId } from './util.js';
import * as P from './perm.js';
import { all, auditStmt, bumpStmt, getBuilding, getThermostat } from './user-api.js';

const MAX_DAYS = 31;
const WHO = 'One-time schedule';

export const oneTimeOut = r => ({
  id: r.id, businessId: r.business_id, name: r.name, heat: r.heat, cool: r.cool, start: r.start_ts, end: r.end_ts,
  buildingIds: JSON.parse(r.building_ids || '[]'), thermostatIds: JSON.parse(r.thermostat_ids || '[]'),
  started: !!r.started, createdBy: r.created_by,
});

async function getOneTime(env, id) {
  const r = await env.DB.prepare('SELECT * FROM one_time_schedules WHERE id = ?').bind(id).first();
  if (!r) throw new HttpError(404, 'One-time schedule not found (it may have ended).');
  return r;
}

// Checks the request and that the user can control every target.
async function clean(env, user, bizId, body) {
  const name = String(body.name || '').trim().slice(0, 80);
  if (!name) throw new HttpError(400, 'Give the one-time schedule a name.');
  const heat = Number(body.heat), cool = Number(body.cool);
  if (!(heat >= 45 && heat <= 90 && cool >= 50 && cool <= 95)) throw new HttpError(400, 'Setpoints must be between 45° and 95°.');
  if (cool - heat < 2) throw new HttpError(400, 'Cool setpoint must be at least 2° above heat setpoint.');
  const start = Number(body.start), end = Number(body.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new HttpError(400, 'Enter a start and an end time.');
  if (end <= start) throw new HttpError(400, 'The end must be after the start.');
  if (end <= Date.now()) throw new HttpError(400, 'The end must be in the future.');
  if (end - start > MAX_DAYS * 86400000) throw new HttpError(400, `A one-time schedule can last up to ${MAX_DAYS} days.`);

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
  return { name, heat, cool, start, end, buildingIds, thermostatIds };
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
async function targetIds(env, r) {
  const o = oneTimeOut(r);
  const ids = new Set(o.thermostatIds);
  if (o.buildingIds.length) {
    const rows = await all(env, `SELECT id FROM thermostats WHERE business_id = ? AND building_id IN (${o.buildingIds.map(() => '?').join(',')})`,
      r.business_id, ...o.buildingIds);
    rows.forEach(t => ids.add(t.id));
  }
  const exist = ids.size ? await all(env, `SELECT id FROM thermostats WHERE business_id = ? AND id IN (${[...ids].map(() => '?').join(',')})`,
    r.business_id, ...ids) : [];
  return exist.map(t => t.id);
}

// Puts the schedule's hold on each target.
async function start(env, r) {
  const ids = await targetIds(env, r);
  const hold = JSON.stringify({ type: 'manual', heat: r.heat, cool: r.cool, until: r.end_ts, by: `One-time: ${r.name}`, oneTimeId: r.id });
  const n = ids.length;
  await env.DB.batch([
    ...ids.map(id => env.DB.prepare('UPDATE thermostats SET hold = ?, hold_seq = hold_seq + 1 WHERE id = ?').bind(hold, id)),
    env.DB.prepare('UPDATE one_time_schedules SET started = 1 WHERE id = ?').bind(r.id),
    bumpStmt(env, r.business_id),
    auditStmt(env, r.business_id, WHO, `"${r.name}" started on ${n} thermostat${n === 1 ? '' : 's'} (${r.heat}°–${r.cool}°)`),
  ]);
}

const releaseStmt = (env, r) => env.DB.prepare(`UPDATE thermostats SET hold = NULL, hold_seq = hold_seq + 1
  WHERE business_id = ? AND json_extract(hold, '$.oneTimeId') = ?`).bind(r.business_id, r.id);

// ---------- dashboard / API ----------
export async function createOneTime({ env, user, body }) {
  const bizId = String(body.businessId || '');
  const o = await clean(env, user, bizId, body);
  const id = newId('ots');
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO one_time_schedules (id, business_id, name, heat, cool, start_ts, end_ts, building_ids, thermostat_ids,
      created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, bizId, o.name, o.heat, o.cool, o.start, o.end,
      JSON.stringify(o.buildingIds), JSON.stringify(o.thermostatIds), user.name, Date.now()),
    auditStmt(env, bizId, user.name, `Created one-time schedule "${o.name}"`),
  ]);
  if (o.start <= Date.now()) await start(env, await getOneTime(env, id));
  return { id };
}

// Only before it starts; a running one can be ended early instead.
export async function updateOneTime({ env, user, params: [id], body }) {
  const r = await getOneTime(env, id);
  if (r.started) throw new HttpError(409, 'This one-time schedule has already started. End it and create a new one instead.');
  await requireControlAll(env, user, r);
  const o = await clean(env, user, r.business_id, body);
  await env.DB.batch([
    env.DB.prepare(`UPDATE one_time_schedules SET name = ?, heat = ?, cool = ?, start_ts = ?, end_ts = ?, building_ids = ?,
      thermostat_ids = ? WHERE id = ?`).bind(o.name, o.heat, o.cool, o.start, o.end, JSON.stringify(o.buildingIds),
      JSON.stringify(o.thermostatIds), id),
    auditStmt(env, r.business_id, user.name, `Updated one-time schedule "${o.name}"`),
  ]);
  if (o.start <= Date.now()) await start(env, await getOneTime(env, id));
}

// Deletes it; if running, its thermostats go back to their schedule.
export async function deleteOneTime({ env, user, params: [id] }) {
  const r = await getOneTime(env, id);
  await requireControlAll(env, user, r);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM one_time_schedules WHERE id = ?').bind(id),
    ...(r.started ? [releaseStmt(env, r), bumpStmt(env, r.business_id)] : []),
    auditStmt(env, r.business_id, user.name, r.started
      ? `Ended one-time schedule "${r.name}" early; its thermostats are back on schedule` : `Deleted one-time schedule "${r.name}"`),
  ]);
}

// ---------- timer (every minute) ----------
export async function runOneTimeSchedules(env) {
  const now = Date.now();
  const ended = await all(env, 'SELECT * FROM one_time_schedules WHERE end_ts <= ?', now);
  for (const r of ended) {
    // Its holds end on their own at the end time. A still-running schedule on the same thermostats had its holds
    // replaced by this one's, so put that one's back on.
    const done = new Set(r.started ? await targetIds(env, r) : []);
    const others = done.size ? await all(env, 'SELECT * FROM one_time_schedules WHERE business_id = ? AND started = 1 AND end_ts > ? AND id != ?',
      r.business_id, now, r.id) : [];
    const stmts = [];
    for (const o of others) {
      if ((await targetIds(env, o)).some(id => done.has(id))) {
        stmts.push(env.DB.prepare('UPDATE one_time_schedules SET started = 0 WHERE id = ?').bind(o.id));
      }
    }
    stmts.push(env.DB.prepare('DELETE FROM one_time_schedules WHERE id = ?').bind(r.id),
      auditStmt(env, r.business_id, WHO, r.started ? `"${r.name}" ended; back on schedule` : `"${r.name}" ended`));
    await env.DB.batch(stmts);
  }
  const due = await all(env, 'SELECT * FROM one_time_schedules WHERE started = 0 AND start_ts <= ? AND end_ts > ? ORDER BY start_ts', now, now);
  for (const r of due) await start(env, r);
}
