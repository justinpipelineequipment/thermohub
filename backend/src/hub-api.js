// Hub API: each business's onsite hub polls these (outbound HTTPS only, no tunnel needed).
//   GET  /hub/config  -> schedules + desired thermostat settings (fetch when configVersion changes)
//   POST /hub/report  -> current thermostat readings and hub-side events (motion overrides, recovery)
import { HttpError, newId, parse } from './util.js';
import { oneTimeOut } from './one-time.js';

const EQUIPMENT = ['idle', 'heating', 'cooling'];
const MODES = ['off', 'heat', 'cool', 'auto'];
const MOTION_KEEP_MS = 366 * 86400000;
const finite = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v, max) => String(v == null ? '' : v).slice(0, max);

function cleanHold(h) {
  if (!h || typeof h !== 'object' || !['manual', 'motion', 'local'].includes(h.type)) return null;
  return { type: h.type, heat: finite(h.heat), cool: finite(h.cool), until: finite(h.until), by: str(h.by, 100) };
}

function cleanState(s) {
  s = s && typeof s === 'object' ? s : {};
  return {
    temp: finite(s.temp),
    humidity: finite(s.humidity),
    occupied: !!s.occupied,
    lastMotion: finite(s.lastMotion),
    equipment: EQUIPMENT.includes(s.equipment) ? s.equipment : 'idle',
    hold: cleanHold(s.hold),
    holdSeq: finite(s.holdSeq),
    recovering: finite(s.recovering),
    alert: s.alert ? str(s.alert, 500) : null,
    alertSince: finite(s.alertSince),
    offlineSince: finite(s.offlineSince),
    // What the thermostat itself is set to (hub 0.2.6+).
    setting: s.setting && typeof s.setting === 'object' && MODES.includes(s.setting.mode)
      ? { mode: s.setting.mode, heat: finite(s.setting.heat), cool: finite(s.setting.cool) } : null,
    rates: s.rates && typeof s.rates === 'object'
      ? { cool: finite(s.rates.cool) || 4, heat: finite(s.rates.heat) || 5 } : { cool: 4, heat: 5 },
  };
}

// Upcoming and running one-time schedules, with their thermostats, so the hub can start them itself if it's offline then.
async function oneTimesFor(env, bizId, tRows) {
  const rows = (await env.DB.prepare('SELECT * FROM one_time_schedules WHERE business_id = ? AND end_ts > ?')
    .bind(bizId, Date.now()).all()).results;
  return rows.map(r => {
    const o = oneTimeOut(r);
    return { id: o.id, name: o.name, heat: o.heat, cool: o.cool, start: o.start, end: o.end, recover: o.recover,
      thermostatIds: tRows.filter(t => o.thermostatIds.includes(t.id) || o.buildingIds.includes(t.building_id)).map(t => t.id) };
  });
}

export async function config({ env, hub }) {
  const [sRows, tRows] = await Promise.all([
    env.DB.prepare('SELECT * FROM schedules WHERE business_id = ?').bind(hub.businessId).all(),
    env.DB.prepare('SELECT * FROM thermostats WHERE business_id = ?').bind(hub.businessId).all(),
  ]);
  const oneTimes = await oneTimesFor(env, hub.businessId, tRows.results);
  await env.DB.prepare('UPDATE businesses SET hub_last_seen = ? WHERE id = ?').bind(Date.now(), hub.businessId).run();
  return {
    configVersion: hub.configVersion,
    schedules: sRows.results.map(r => ({ id: r.id, name: r.name, ...JSON.parse(r.data) })),
    thermostats: tRows.results.map(r => ({
      id: r.id, entity: r.entity, name: r.name, buildingId: r.building_id, scheduleId: r.schedule_id,
      mode: r.disabled ? 'off' : r.mode, hold: r.hold && !r.disabled ? JSON.parse(r.hold) : null, holdSeq: r.hold_seq,
      disabled: !!r.disabled,  // hub 0.2.7+: keep it Off and ignore schedules, holds and motion
    })),
    oneTimes,
  };
}

export async function report({ env, hub, body }) {
  if (!body || typeof body !== 'object') throw new HttpError(400, 'Report body missing.');
  const now = Date.now();
  const list = Array.isArray(body.thermostats) ? body.thermostats.slice(0, 500) : [];
  const [rows, open] = await Promise.all([
    env.DB.prepare('SELECT id, entity, name, state FROM thermostats WHERE business_id = ?').bind(hub.businessId).all(),
    env.DB.prepare('SELECT thermostat_id, MIN(start_ts) AS start_ts FROM motion WHERE business_id = ? AND end_ts IS NULL GROUP BY thermostat_id')
      .bind(hub.businessId).all(),
  ]).then(([a, b]) => [a.results, b.results]);
  const existing = new Map(rows.map(r => [r.entity, r.id]));
  const names = new Map(rows.map(r => [r.id, r.name]));
  const wasOccupied = new Map(rows.map(r => [r.id, !!(parse(r.state) || {}).occupied]));
  const openSince = new Map(open.map(r => [r.thermostat_id, r.start_ts]));

  const stmts = [];
  const audit = (id, text) => env.DB.prepare('INSERT INTO audit (ts, business_id, user_name, text, thermostat_id) VALUES (?, ?, ?, ?, ?)')
    .bind(now, hub.businessId, 'Motion', text, id);
  const motionStart = id => [
    env.DB.prepare('INSERT INTO motion (business_id, thermostat_id, start_ts) VALUES (?, ?, ?)').bind(hub.businessId, id, now),
    audit(id, `Motion detected at ${names.get(id)}`)];
  const motionEnd = id => {
    const mins = openSince.has(id) ? Math.max(1, Math.round((now - openSince.get(id)) / 60000)) : null;
    return [env.DB.prepare('UPDATE motion SET end_ts = ? WHERE thermostat_id = ? AND end_ts IS NULL').bind(now, id),
      audit(id, `Motion ended at ${names.get(id)}${mins ? ` (lasted ${mins < 60 ? mins + ' min' : (mins / 60).toFixed(1) + ' h'})` : ''}`)];
  };
  for (const t of list) {
    const entity = str(t.entity, 200);
    if (!/^climate\.[a-z0-9_]+$/.test(entity)) continue;
    const clean = cleanState(t.state);
    const state = JSON.stringify(clean);
    const model = str(t.model || 'ecobee', 100);
    const id = existing.get(entity);
    if (id) {
      stmts.push(env.DB.prepare('UPDATE thermostats SET state = ?, reported_at = ?, model = ? WHERE id = ?')
        .bind(state, now, model, id));
      if (clean.occupied && !wasOccupied.get(id)) stmts.push(...motionStart(id));
      if (!clean.occupied && wasOccupied.get(id)) stmts.push(...motionEnd(id));
    } else {
      const newIdValue = newId('t');
      const name = str(t.name || entity, 80);
      existing.set(entity, newIdValue);
      names.set(newIdValue, name);
      stmts.push(
        env.DB.prepare('INSERT INTO thermostats (id, business_id, name, entity, model, state, reported_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(newIdValue, hub.businessId, name, entity, model, state, now),
        env.DB.prepare('INSERT INTO audit (ts, business_id, user_name, text, thermostat_id) VALUES (?, ?, ?, ?, ?)')
          .bind(now, hub.businessId, 'Hub', `New thermostat found: ${name}. Assign it to a building.`, newIdValue));
      if (clean.occupied) stmts.push(...motionStart(newIdValue));
    }
  }
  if (Math.random() < 0.01) {  // ~every 25 min per hub is plenty for a one-year limit
    stmts.push(env.DB.prepare('DELETE FROM motion WHERE business_id = ? AND start_ts < ? AND end_ts IS NOT NULL')
      .bind(hub.businessId, now - MOTION_KEEP_MS));
  }

  const events = Array.isArray(body.events) ? body.events.slice(0, 100) : [];
  for (const e of events) {
    stmts.push(env.DB.prepare('INSERT INTO audit (ts, business_id, user_name, text, thermostat_id) VALUES (?, ?, ?, ?, ?)')
      .bind(finite(e.ts) || now, hub.businessId, str(e.who || 'Hub', 60), str(e.text, 500), existing.get(str(e.entity, 200)) || null));
  }

  stmts.push(env.DB.prepare('UPDATE businesses SET hub_last_seen = ?, hub_version = ? WHERE id = ?')
    .bind(now, str(body.version || 'unknown', 60), hub.businessId));
  await env.DB.batch(stmts);
  return { configVersion: hub.configVersion };
}
