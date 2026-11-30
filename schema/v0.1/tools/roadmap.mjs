// Living roadmap record: validate, check exceptions against a clock, and group views for Mission Control.
// Pure and offline. Roadmap inclusion grants no authority; items point to authoritative work records.
//
//   node tools/roadmap.mjs check ROADMAP.json [--now ISO] [--json]
// Exit 1 when any action-level exception or invalid record is found.
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROADMAP_FIELDS, namedFields, droppedFields, NOT_ALLOWED } from './named-fields.mjs';

const here = new URL('..', import.meta.url).pathname;
const load = (f) => JSON.parse(readFileSync(join(here, 'schemas', f), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
addFormats(ajv); ajv.addSchema(load('vocabulary.schema.json'));
const check = ajv.compile(load('roadmap.schema.json'));
const CLOSED = ['done', 'dropped', 'missed'];
const blank = (s) => typeof s !== 'string' || s.trim() === '';

export function validateRoadmap(doc) {
  if (!doc || typeof doc !== 'object') return { valid: false, errors: ['/ roadmap must be an object'] };
  const errors = check(doc) ? [] : check.errors.map((e) => `${e.instancePath || '/'} ${e.message}`);
  const seen = new Set();
  for (const [i, it] of (Array.isArray(doc.items) ? doc.items : []).entries()) {
    if (it && seen.has(it.id)) errors.push(`/items/${i}/id duplicate id ${it.id}`);
    if (it) seen.add(it.id);
    errors.push(...droppedFields(it, ROADMAP_FIELDS).map((k) => `/items/${i}/${k} ${NOT_ALLOWED}`));
  }
  return { valid: errors.length === 0, errors };
}

const rowsOf = (history) => (Array.isArray(history) ? history.filter((h) => h !== null && typeof h === 'object' && !Array.isArray(h)) : []);
/** The newest row about the status says dropped, and why. An older drop doesn't cover a new one, and a row with no readable time leaves it open. */
function droppedRecorded(it) {
  const about = rowsOf(it.history).filter((h) => h.field === 'status'); const at = (h) => (typeof h.at === 'string' ? Date.parse(h.at) : NaN);
  if (!about.length || !about.every((h) => Number.isFinite(at(h)))) return false;
  const last = about.reduce((a, h) => (at(a) > at(h) ? a : h));
  return last.to === 'dropped' && !blank(last.reason);
}
/** Exceptions from the records alone. level 'action' needs a human; 'note' is information. */
export function checkRoadmap(doc, now = new Date().toISOString()) {
  const today = new Date(now).toISOString().slice(0, 10);
  const items = Array.isArray(doc && doc.items) ? doc.items : [];
  const ids = new Set(items.map((i) => i.id));
  const out = [];
  const add = (it, kind, level, detail) => out.push({ id: it.id, kind, level, detail });
  for (const it of items) {
    const open = !CLOSED.includes(it.status);
    if (it.horizon === 'now' && blank(it.decision)) add(it, 'now_without_decision', 'action', 'Now is an approved commitment and needs a decision reference');
    if (it.horizon === 'now' && blank(it.capacity)) add(it, 'now_without_capacity', 'action', 'Now needs confirmed capacity');
    if (open && it.review_date && it.review_date < today) add(it, 'review_overdue', 'action', `review was due ${it.review_date}`);
    if (open && it.forecast && it.baseline && it.forecast > it.baseline.date) add(it, 'forecast_slipped', 'note', `forecast ${it.forecast} is after baseline ${it.baseline.date}`);
    if (open && it.baseline && it.baseline.date < today) add(it, 'missed_not_recorded', 'action', `baseline ${it.baseline.date} has passed and status is ${it.status}`);
    if (it.status === 'dropped' && !droppedRecorded(it)) add(it, 'dropped_not_recorded', 'action', 'dropped needs a history row that says so, with a reason');
    if (it.history !== undefined && !(Array.isArray(it.history) && rowsOf(it.history).length === it.history.length)) add(it, 'history_unreadable', 'action', 'history is there and is not a list of rows, so what it says is not known');
    for (const h of rowsOf(it.history)) {
      if (/^baseline(\.|$)/.test(h.field) && blank(h.decision)) add(it, 'baseline_changed_without_decision', 'action', `baseline changed at ${h.at} without a decision reference`);
    }
    for (const d of it.dependencies || []) if (!ids.has(d)) add(it, 'dangling_dependency', 'action', `depends on unknown item ${d}`);
    if (it.status === 'done' && !it.actual) add(it, 'done_without_actual', 'action', 'done needs an actual date');
    if (it.status === 'in_progress' && !(it.work_refs && it.work_refs.length)) add(it, 'no_work_refs_for_in_progress', 'action', 'in progress needs a pointer to the authoritative work record');
  }
  out.sort((a, b) => (a.level === b.level ? 0 : a.level === 'action' ? -1 : 1));
  return out;
}

/** What an item continues, by id: entries of work_refs that are exactly continues:ID. Nothing else of work_refs leaves the record. */
function continued(it) {
  const ids = (Array.isArray(it.work_refs) ? it.work_refs : []).filter((w) => typeof w === 'string' && !w.includes('\n') && /^continues:RM-[A-Z]{2,6}-\d{3}$/.test(w)).map((w) => w.slice('continues:'.length)).filter((id) => id !== it.id);
  return ids.length ? { continues: ids } : {};
}
/** Group by function, then horizon, for Mission Control. Dropped items are omitted. */
export function views(doc) {
  const by = {};
  for (const it of (doc && doc.items) || []) {
    if (it.status === 'dropped') continue;
    const f = (by[it.function] ||= { now: [], next: [], later: [] });
    f[it.horizon].push({ id: it.id, title: it.title, status: it.status, owner: it.owner, baseline: it.baseline && it.baseline.date, forecast: it.forecast, actual: it.actual, ...continued(it), ...namedFields(it, ROADMAP_FIELDS) });
  }
  return by;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const [cmd, file] = argv;
  if (cmd !== 'check' || !file || file.startsWith('--')) { console.error('usage: roadmap.mjs check ROADMAP.json [--now ISO] [--json]'); process.exit(2); }
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  const v = validateRoadmap(doc);
  const ex = checkRoadmap(doc, opt('now') || new Date().toISOString());
  const action = v.errors.length + ex.filter((e) => e.level === 'action').length;
  if (argv.includes('--json')) console.log(JSON.stringify({ valid: v.valid, errors: v.errors, exceptions: ex, views: views(doc) }, null, 2));
  else {
    for (const e of v.errors) console.log(`INVALID ${e}`);
    for (const e of ex) console.log(`${e.level === 'action' ? 'EXCEPTION' : 'note'} ${e.id} ${e.kind} ${e.detail}`);
    console.log(`${(doc.items || []).length} items, ${action} needing action`);
  }
  process.exit(action ? 1 : 0);
}
