// Scheduler records: validate responsibilities and occurrences, then assess them against a clock.
// Pure and offline. Native schedulers trigger the work; this layer records, checks and reports.
// Exceptions come from the records alone, so a missed wake is visible even when no worker ran.
//
//   node tools/schedule.mjs assess RESPONSIBILITIES.json OCCURRENCES.json [--now ISO] [--json]
// Exit 1 when any action-level exception or invalid record is found.
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OCCURRENCE_FIELDS, namedFields, droppedFields, NOT_ALLOWED } from './named-fields.mjs';

const here = fileURLToPath(new URL('..', import.meta.url));
const load = (f) => JSON.parse(readFileSync(join(here, 'schemas', f), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
addFormats(ajv); ajv.addSchema(load('vocabulary.schema.json'));
const respCheck = ajv.compile(load('responsibility.schema.json'));
const occCheck = ajv.compile(load('occurrence.schema.json'));
const ID = Object.fromEntries(['occurrence_id', 'responsibility_id'].map((k) => [k, new RegExp(load('occurrence.schema.json').properties[k].pattern, 'u')]));
/** An id in the schema's form, or null: no other text of a record is printed as one. */
const idOf = (o, k) => (typeof o[k] === 'string' && ID[k].test(o[k]) ? o[k] : null);
const DAY = 86400000;
const WD = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const errs = (fn) => fn.errors.map((e) => `${e.instancePath || '/'} ${e.message}`);

// ---- time helpers (local dates are 'YYYY-MM-DD' strings in the responsibility's time zone)
const dayNum = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / DAY;
const dayStr = (n) => new Date(n * DAY).toISOString().slice(0, 10);
const weekday = (n) => new Date(n * DAY).getUTCDay();
const dim = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-based
function parts(ms, tz) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return Object.fromEntries(f.formatToParts(ms).map((p) => [p.type, p.value]));
}
const offset = (ms, tz) => { const p = parts(ms, tz); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000; };
export const localDate = (ms, tz) => { const p = parts(ms, tz); return `${p.year}-${p.month}-${p.day}`; };
/** UTC instant of a local wall-clock time; correct across DST changes. */
export function zonedToUtc(date, time, tz) {
  const guess = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), +time.slice(0, 2), +time.slice(3, 5));
  const first = guess - offset(guess, tz);
  return guess - offset(first, tz);
}
export function addDuration(ms, dur, sign = 1) {
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(dur || '');
  if (!m) return NaN;
  const [y, mo, w, d, h, mi, s] = m.slice(1).map((x) => Number(x || 0));
  const dt = new Date(ms); const day = dt.getUTCDate();
  // Months move to the same day, or the month's last day when it has fewer (31 March less a month is 28 or 29 February).
  dt.setUTCDate(1); dt.setUTCMonth(dt.getUTCMonth() + sign * (y * 12 + mo)); dt.setUTCDate(Math.min(day, dim(dt.getUTCFullYear(), dt.getUTCMonth() + 1)));
  return dt.getTime() + sign * ((w * 7 + d) * DAY + h * 3600e3 + mi * 60e3 + s * 1000);
}
const validTz = (tz) => { try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true; } catch { return false; } };

// ---- validation
export function validateResponsibility(r) {
  if (!r || typeof r !== 'object') return { valid: false, errors: ['/ responsibility must be an object'] };
  const errors = respCheck(r) ? [] : errs(respCheck);
  if (typeof r.timezone === 'string' && !validTz(r.timezone)) errors.push(`/timezone ${r.timezone} is not a known IANA time zone`);
  if (r.jurisdiction === 'unknown' && r.rule && r.rule.kind === 'fixed_date') errors.push('/rule fixed_date cannot be verified while jurisdiction is unknown');
  if (r.deputy && r.deputy === r.owner) errors.push('/deputy must differ from owner');
  return { valid: errors.length === 0, errors };
}
export function validateOccurrence(o) {
  if (!o || typeof o !== 'object') return { valid: false, errors: ['/ occurrence must be an object'] };
  const errors = occCheck(o) ? [] : errs(occCheck);
  if (typeof o.occurrence_id === 'string' && !o.occurrence_id.startsWith(`${o.responsibility_id}@`)) errors.push('/occurrence_id must be responsibility_id@due date');
  if (Date.parse(o.ready_at) > Date.parse(o.due_at)) errors.push('/ready_at must not be after due_at');
  if (o.expires_at && Date.parse(o.expires_at) < Date.parse(o.due_at)) errors.push('/expires_at must not be before due_at');
  errors.push(...droppedFields(o, OCCURRENCE_FIELDS).map((k) => `/${k} ${NOT_ALLOWED}`));
  return { valid: errors.length === 0, errors };
}
export const occurrenceId = (r, date) => `${r.id}@${date}`;

// ---- rule expansion (calendar subset, business days, single dates, relative events)
const rrule = (s) => Object.fromEntries(s.split(';').map((kv) => kv.split('=')));
function calendarMatch(rule, n) {
  const start = dayNum(rule.dtstart); if (n < start) return false;
  const p = rrule(rule.rrule); const every = Number(p.INTERVAL || 1);
  const byday = p.BYDAY ? p.BYDAY.split(',').map((t) => ({ ord: Number(t.slice(0, -2) || 0), wd: WD.indexOf(t.slice(-2)) })) : null;
  if (p.FREQ === 'DAILY') return (n - start) % every === 0 && (!byday || byday.some((b) => b.wd === weekday(n)));
  if (p.FREQ === 'WEEKLY') {
    const monday = start - ((weekday(start) + 6) % 7);
    return Math.floor((n - monday) / 7) % every === 0 && (byday || [{ wd: weekday(start) }]).some((b) => b.wd === weekday(n));
  }
  if (p.FREQ !== 'MONTHLY') throw new Error(`calendar rule: FREQ ${p.FREQ} is not supported (DAILY, WEEKLY or MONTHLY)`);
  const d = dayStr(n); const y = +d.slice(0, 4); const m = +d.slice(5, 7); const day = +d.slice(8, 10); const len = dim(y, m);
  if (((y - +rule.dtstart.slice(0, 4)) * 12 + m - +rule.dtstart.slice(5, 7)) % every !== 0) return false;
  if (p.BYMONTHDAY) return p.BYMONTHDAY.split(',').map(Number).some((md) => (md > 0 ? md : len + md + 1) === day);
  if (byday) return byday.some((b) => b.wd === weekday(n) && (!b.ord || (b.ord > 0 ? Math.ceil(day / 7) === b.ord : Math.floor((len - day) / 7) + 1 === -b.ord)));
  return day === +rule.dtstart.slice(8, 10);
}
function businessDayMatch(rule, n) {
  const d = dayStr(n); const y = +d.slice(0, 4); const m = +d.slice(5, 7);
  if (rule.months && !rule.months.includes(m)) return false;
  const first = dayNum(`${d.slice(0, 7)}-01`); const hol = new Set(rule.holidays || []); const days = [];
  for (let i = first; i < first + dim(y, m); i++) if (weekday(i) % 6 !== 0 && !hol.has(dayStr(i))) days.push(i);
  return days[rule.ordinal > 0 ? rule.ordinal - 1 : days.length + rule.ordinal] === n;
}
/** Expected due instants in [fromMs, toMs): [{ occurrence_id, date, due_at, ready_at }]. */
export function expectedDues(r, fromMs, toMs) {
  const rule = r.rule; const time = r.due_time || '17:00'; const out = [];
  const add = (date, dueMs) => {
    if (r.active_from && date < r.active_from) return;
    if (dueMs >= fromMs && dueMs < toMs) out.push({ occurrence_id: occurrenceId(r, date), date, due_at: new Date(dueMs).toISOString(), ready_at: new Date(addDuration(dueMs, r.lead_time, -1)).toISOString() });
  };
  if (rule.kind === 'fixed_date' || rule.kind === 'one_off') add(rule.date, zonedToUtc(rule.date, time, r.timezone));
  else if (rule.kind === 'relative' && rule.event_at) { const ms = addDuration(Date.parse(rule.event_at), rule.offset, rule.direction === 'before' ? -1 : 1); add(localDate(ms, r.timezone), ms); }
  else if (rule.kind === 'calendar' || rule.kind === 'business_day') {
    const match = rule.kind === 'calendar' ? calendarMatch : businessDayMatch;
    for (let n = dayNum(localDate(fromMs, r.timezone)) - 1; n <= dayNum(localDate(toMs, r.timezone)) + 1; n++) {
      if (match(rule, n)) add(dayStr(n), zonedToUtc(dayStr(n), time, r.timezone));
    }
  }
  return out;
}

// ---- assessment
/** The one due boundary: past due only strictly after the due instant. At the due instant it is still ahead. */
export const pastDue = (dueMs, t) => dueMs < t;
/** Gap allowed between activity signs on a running occurrence when the responsibility sets no max_activity_gap. */
export const DEFAULT_ACTIVITY_GAP = 'PT2H';
const says = (s) => typeof s === 'string' && /[\p{L}\p{N}]/u.test(s);
/** Evidence entries that count: text, or an object whose ref is text, with at least one letter or digit. Anything else proves nothing. */
const evidenceOf = (o) => (Array.isArray(o.evidence) ? o.evidence : []).filter((e) => says(e) || (e && says(e.ref)));
/** The one definition of a proven completion. */
export const verified = (o) => o.state === 'completed' && evidenceOf(o).length > 0;
const CLOSED = ['completed', 'cancelled', 'superseded'];
const STATES = ['scheduled', 'due', 'running', 'blocked', 'awaiting_authority', 'completed', 'missed', 'cancelled', 'unknown', 'superseded'];
/** A state nobody can read says nothing has started: shown as scheduled, and raised as an exception. */
const stateOf = (o) => (STATES.includes(o.state) ? o.state : 'scheduled');
export const isOpen = (o) => !CLOSED.includes(o.state) || (o.state === 'completed' && !verified(o));
const passed = (o) => namedFields(o, OCCURRENCE_FIELDS);
/** A malformed named field is dropped; it says nothing about the blocker. */
const withoutNamed = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !OCCURRENCE_FIELDS.includes(k)));
const group = (xs, k) => { const m = new Map(); for (const x of xs) if (x[k]) m.set(x[k], [...(m.get(x[k]) || []), x]); return m; };

/**
 * Per responsibility: acting owner, next due, last verified completion, upcoming items and exceptions.
 * opts: { unavailable: [principalId], lookbackDays = 35, horizonDays = 92 }.
 * Exception levels: 'action' needs a human or agent decision; 'info' is reported, not an error.
 */
export function assess(responsibilities, occurrences, now, opts = {}) {
  const t = Date.parse(now); const away = new Set(opts.unavailable || []);
  const from = t - (opts.lookbackDays ?? 35) * DAY; const to = t + (opts.horizonDays ?? 92) * DAY;
  const occs = []; const unplaced = [];
  const unplace = (kind, o, detail, level = 'action') => unplaced.push({ kind, level, occurrence_id: (o && typeof o.occurrence_id === 'string' && o.occurrence_id) || null, responsibility_id: (o && o.responsibility_id) || null, acting_owner: (o && o.owner) || null, detail });
  for (const o of occurrences || []) {
    if (!o || typeof o !== 'object' || typeof o.occurrence_id !== 'string' || !o.occurrence_id) unplace('unreadable_record', o, 'record has no usable occurrence_id, so it cannot be placed');
    else occs.push(o);
  }
  const invalid = []; const known = new Set(); const results = []; const duties = [];
  for (const r of responsibilities || []) {
    const v = validateResponsibility(r);
    if (!v.valid) { invalid.push({ id: (r && r.id) || null, errors: v.errors }); continue; }
    known.add(r.id);
    const mine = occs.filter((o) => o.responsibility_id === r.id); const byId = group(mine, 'occurrence_id');
    const exceptions = [];
    const flag = (kind, id, detail, level = 'action') => exceptions.push({ kind, level, occurrence_id: id, detail });
    for (const [id, g] of byId) if (g.length > 1) flag('duplicate', id, `${g.length} records share occurrence_id`);
    for (const [key, g] of group(mine, 'dispatch_key')) if (g.length > 1) flag('duplicate', g[0].occurrence_id, `dispatch_key ${key} used by ${g.length} records`);
    const done = new Set([...byId].filter(([, g]) => g.some(verified) && !g.some(isOpen)).map(([id]) => id)); const reported = new Set();
    for (const o of mine) {
      const id = o.occurrence_id;
      if (o.state === 'completed' && !verified(o)) flag('completed_without_evidence', id, 'completion without evidence is not completion');
      if (o.state === 'running') {
        const seen = o.last_activity_at || o.last_change_at; const gap = r.max_activity_gap || DEFAULT_ACTIVITY_GAP;
        if (!(addDuration(Date.parse(seen), gap) >= t)) flag('stalled', id, `running with no activity since ${seen} (allowed gap ${gap}${o.last_activity_at ? '' : ', no last_activity_at'})`);
      }
      if (o.state === 'blocked' && !validateOccurrence(withoutNamed(o)).valid) flag('unnamed_blocker', id, 'blocked without a valid named blocker (what, since, unblock action and owner): counts as idle');
      if (isOpen(o) && !Number.isFinite(Date.parse(o.due_at))) flag('unreadable_record', id, 'open record with an unreadable due_at, so it has no date of its own');
      if (!STATES.includes(o.state)) flag('unreadable_record', id, `unrecognised state ${JSON.stringify(o.state)}: treated as open and not started`);
      if (o.state === 'missed' && Date.parse(o.due_at) >= t && !(Date.parse(o.ready_at) > t)) flag('missed', id, `recorded as missed with due ${o.due_at} still ahead: ready and not started`);
      if (o.state === 'unknown') flag('unknown_outcome', id, `dispatch ${o.dispatch_key || '(no key)'} outcome unknown: reconcile before any retry; never auto-retried`);
      const moved = typeof id === 'string' && Number.isFinite(Date.parse(o.due_at)) && id.split('@')[1] !== localDate(Date.parse(o.due_at), r.timezone);
      if (r.protected && (o.state === 'cancelled' || moved) && !o.change_reason) flag('silent_change', id, `protected occurrence ${o.state === 'cancelled' ? 'cancelled' : `moved to ${o.due_at}`} without change_reason`);
      if (done.has(id) || verified(o) || reported.has(id) || ['cancelled', 'unknown'].includes(o.state) || !pastDue(Date.parse(o.due_at), t)) continue;
      reported.add(id);
      if (o.state === 'running') flag('overdue_running', id, `running past due ${o.due_at}`);
      else flag('missed', id, `due ${o.due_at} passed; state ${o.state}, no verified completion`);
    }
    // A one-time date is never too old to be missed; a repeating rule looks back lookbackDays.
    const expected = expectedDues(r, ['calendar', 'business_day'].includes(r.rule.kind) ? from : -Infinity, to);
    duties.push({ r, expected });
    for (const e of expected) if (pastDue(Date.parse(e.due_at), t) && !byId.has(e.occurrence_id)) flag('missed', e.occurrence_id, `due ${e.due_at} passed with no occurrence recorded`);
    // Every open record is listed as itself; a shared id never lets one record hide another.
    const inWindow = (o) => Date.parse(o.due_at) >= t && Date.parse(o.due_at) < to;
    const entry = (o) => ({ occurrence_id: o.occurrence_id, date: o.occurrence_id.split('@')[1], due_at: o.due_at, ready_at: o.ready_at, state: stateOf(o), ...passed(o) });
    const upcoming = expected.filter((e) => Date.parse(e.due_at) >= t).flatMap((e) => {
      const g = byId.get(e.occurrence_id) || []; const open = g.filter(isOpen);
      if (!open.length) return [{ ...e, state: g.length ? g[0].state : 'scheduled', ...passed(g[0]) }];
      return open.map((o) => (Number.isFinite(Date.parse(o.due_at)) && Date.parse(o.due_at) !== Date.parse(e.due_at) ? entry(o) : { ...e, ready_at: o.ready_at, state: stateOf(o), ...passed(o) }));
    });
    const onRule = new Set(upcoming.map((u) => u.occurrence_id));
    for (const [id, g] of byId) {
      if (onRule.has(id)) continue;
      const open = g.filter(isOpen);
      upcoming.push(...(open.length || g.length === 1 ? open : g.slice(0, 1)).filter(inWindow).map(entry));
    }
    upcoming.sort((a, b) => Date.parse(a.due_at) - Date.parse(b.due_at));
    const owner = away.has(r.owner) ? null : r.owner; const deputy = r.deputy && !away.has(r.deputy) ? r.deputy : null;
    const acting_owner = owner || deputy;
    if (!acting_owner) flag('no_owner', null, `owner ${r.owner} unavailable and no available deputy`);
    if (r.protected && !r.deputy) flag('owner_without_deputy', null, `protected item owned by ${r.owner} has no deputy`);
    if (r.automation.status === 'NOT_AUTOMATED') flag('not_automated', null, `NOT AUTOMATED: fallback owner ${r.automation.fallback_owner}`, 'info');
    const last = mine.filter(verified).sort((a, b) => Date.parse(b.due_at) - Date.parse(a.due_at))[0];
    results.push({
      id: r.id, title: r.title, function: r.function, owner: r.owner, deputy: r.deputy || null, acting_owner, protected: r.protected,
      automation: r.automation.status, fallback_owner: r.automation.fallback_owner || null,
      next_due: (upcoming.find((u) => !CLOSED.includes(u.state) && Date.parse(u.due_at) >= t) || {}).due_at || null,
      last_verified_completion: last ? { occurrence_id: last.occurrence_id, due_at: last.due_at, completed_at: last.last_change_at, evidence: evidenceOf(last).length } : null,
      upcoming, exceptions,
    });
  }
  for (const i of invalid) unplaced.push({ kind: 'invalid_responsibility', level: 'action', occurrence_id: null, responsibility_id: i.id, acting_owner: null, detail: `not scheduled: ${i.errors.join('; ')}` });
  for (const o of occs) if (!known.has(o.responsibility_id)) unplace('orphan_record', o, `record under an invalid or unknown responsibility; state ${o.state}`, isOpen(o) ? 'action' : 'info');
  const orphans = [...new Set(occs.filter((o) => !known.has(o.responsibility_id)).map((o) => o.occurrence_id))];
  // Conservation: every record, and every rule date without a record of its own, lands in exactly one class.
  const rows = new Map(results.map((r) => [r.id, r])); const ready_open = [];
  const accounted = { records: { closed: 0, ready_open: 0, not_ready: 0, exception: 0 }, rule_dates: { recorded: 0, missed: 0, ready_open: 0, not_ready: 0 } };
  const ready = (o, owner) => { const r = rows.get(o.responsibility_id); ready_open.push({ occurrence_id: (typeof o.occurrence_id === 'string' && o.occurrence_id) || null, responsibility_id: o.responsibility_id ?? null, title: (r && r.title) ?? null, acting_owner: (r ? r.acting_owner : owner) ?? null, due_at: o.due_at ?? null, ready_at: o.ready_at ?? null, state: stateOf(o), ...passed(o) }); };
  for (const o of occurrences || []) {
    if (!o || typeof o !== 'object') accounted.records.exception++;
    else if (!isOpen(o)) accounted.records.closed++;
    else if (Date.parse(o.ready_at) > t) accounted.records.not_ready++;
    else { accounted.records.ready_open++; ready(o, o.owner); }
  }
  const dropped_fields = (occurrences || []).flatMap((o, position) => droppedFields(o, OCCURRENCE_FIELDS).map((field) => ({ occurrence_id: idOf(o, 'occurrence_id'), responsibility_id: idOf(o, 'responsibility_id'), field, ...(idOf(o, 'occurrence_id') ? {} : { position }) })));
  const key = (rid, id) => JSON.stringify([rid, id]); const recorded = new Set(occs.map((o) => key(o.responsibility_id, o.occurrence_id))); const listed = new Set();
  for (const { r, expected } of duties) for (const e of [...expected, ...expectedDues(r, to, addDuration(t, r.lead_time) + 7 * DAY)]) {
    const k = key(r.id, e.occurrence_id); const n = accounted.rule_dates;
    if (recorded.has(k)) n.recorded++;
    else if (Date.parse(e.due_at) < t) n.missed++;
    else if (Date.parse(e.ready_at) > t) n.not_ready++;
    else { n.ready_open++; if (!listed.has(k)) ready({ ...e, responsibility_id: r.id }); listed.add(k); }
  }
  return { now: new Date(t).toISOString(), responsibilities: results, invalid, orphans, unplaced, ready_open, accounted, dropped_fields };
}

/**
 * Heartbeat of an independent checker. lastRunAt must be read from outside the checker (for example the
 * modification time of the file it writes, or the native scheduler's run log), never reported by the checker itself.
 */
export function checkerStatus(lastRunAt, interval, now) {
  const due = addDuration(Date.parse(lastRunAt), interval);
  return { last_run_at: lastRunAt || null, interval, stale: !(due >= Date.parse(now)) };
}

/** Mission Control view: dated items for the next `days`, plus the exception queue. Optional `checker` is a checkerStatus(). */
export function forwardCalendar(assessment, days, checker) {
  const t = Date.parse(assessment.now); const end = t + days * DAY; const items = []; const exceptions = [...(assessment.unplaced || [])];
  for (const r of assessment.responsibilities) {
    // Open work only. Completion without evidence, or an id shared by several records, is not closed.
    const unsettled = new Set(r.exceptions.filter((e) => ['completed_without_evidence', 'duplicate'].includes(e.kind)).map((e) => e.occurrence_id));
    const closed = (u) => CLOSED.includes(u.state) && !unsettled.has(u.occurrence_id);
    for (const u of r.upcoming) if (Date.parse(u.due_at) < end && !closed(u)) items.push({ ...u, responsibility_id: r.id, title: r.title, acting_owner: r.acting_owner, automation: r.automation });
    for (const e of r.exceptions) exceptions.push({ ...e, responsibility_id: r.id, acting_owner: r.acting_owner });
  }
  if (checker && checker.stale) exceptions.push({ kind: 'checker_stale', level: 'action', occurrence_id: null, responsibility_id: null, acting_owner: null, detail: `checker last ran ${checker.last_run_at || 'never'}, interval ${checker.interval}: nothing is being watched` });
  items.sort((a, b) => Date.parse(a.due_at) - Date.parse(b.due_at));
  exceptions.sort((a, b) => (a.level === b.level ? 0 : a.level === 'action' ? -1 : 1));
  return { from: assessment.now, to: new Date(end).toISOString(), items, exceptions, ready_open: assessment.ready_open, ...(checker ? { checker } : {}) };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const [cmd, rf, of] = argv;
  if (cmd !== 'assess' || !rf || !of || of.startsWith('--')) { console.error('usage: schedule.mjs assess RESPONSIBILITIES.json OCCURRENCES.json [--now ISO] [--json]'); process.exit(2); }
  const a = assess(JSON.parse(readFileSync(rf, 'utf8')), JSON.parse(readFileSync(of, 'utf8')), opt('now') || new Date().toISOString());
  const action = a.unplaced.filter((e) => e.level === 'action').length + a.responsibilities.reduce((n, r) => n + r.exceptions.filter((e) => e.level === 'action').length, 0);
  if (argv.includes('--json')) console.log(JSON.stringify(a, null, 2));
  else {
    for (const i of a.invalid) console.log(`INVALID ${i.id || '(no id)'}: ${i.errors.join('; ')}`);
    console.log(['ID', 'ACTING OWNER', 'NEXT DUE', 'LAST VERIFIED', 'AUTOMATION'].join('\t'));
    for (const r of a.responsibilities) {
      console.log([r.id, r.acting_owner || 'NONE', r.next_due || '-', r.last_verified_completion ? r.last_verified_completion.due_at : '-', r.automation].join('\t'));
      for (const e of r.exceptions) console.log(`  ${e.level === 'action' ? 'EXCEPTION' : 'note'} ${e.kind} ${e.occurrence_id || ''} ${e.detail}`);
    }
    for (const e of a.unplaced) if (e.kind !== 'invalid_responsibility') console.log(`${e.level === 'action' ? 'EXCEPTION' : 'note'} ${e.kind} ${e.occurrence_id || ''} ${e.detail}`);
  }
  if (!argv.includes('--json')) for (const d of a.dropped_fields) console.log(`DROPPED ${d.occurrence_id ?? `(record at position ${d.position})`} ${d.field}`);
  process.exit(action || a.dropped_fields.length ? 1 : 0);
}
