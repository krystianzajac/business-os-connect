// Register at creation: a handoff, question or promise becomes a one-off responsibility and its
// scheduled occurrence in the same call that makes it. A task announced but never registered counts as dropped.
//
//   node tools/commit.mjs add --title T --owner P --due ISO --kind handoff|question|promise --ref REF
//        --responsibilities FILE --occurrences FILE [--evidence TEXT] [--now ISO]
// Prints the two records as JSON. Exit 1 and write nothing when either record is invalid.
//
// Every rule makes its own records: each period gets one occurrence, once, when it opens (ready_at).
//   node tools/commit.mjs materialise --responsibilities FILE --occurrences FILE [--now ISO]
// Prints the records it added as JSON; writes nothing when there are none.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isInstant } from '../lib/instant.js';
import { withLock } from '../lib/lock.js';
import { pathToFileURL } from 'node:url';
import { validateResponsibility, validateOccurrence, occurrenceId, isOpen, expectedDues, addDuration, pastDue } from './schedule.mjs';

const EVIDENCE = {
  handoff: 'Hand-back read and acknowledged by the receiver',
  question: 'Answer recorded where the asker reads it',
  promise: 'Promised action done, with a checkable reference',
};
const readList = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : []);
const writeJson = (f, v) => { const tmp = `${f}.${process.pid}.tmp`; writeFileSync(tmp, `${JSON.stringify(v, null, 2)}\n`, { flag: 'wx' }); renameSync(tmp, f); };

/**
 * Append a one-off responsibility (rule one_off) and its scheduled occurrence to files.responsibilities and
 * files.occurrences. Both are validated first; on any error nothing is written and an Error with .errors is thrown.
 * Declared limit: the two files are replaced one after the other, so a crash between the two leaves the responsibility alone.
 */
export function registerCommitment(fields, files, now = new Date().toISOString()) {
  // Read, number and write under one lock on the responsibilities file, so two callers never take the same id or lose a record.
  return withLock(files.responsibilities, () => register(fields, files, now));
}
function register({ title, owner, due_at, kind, ref, evidence_expected }, files, now) {
  if (!isInstant(now)) throw Object.assign(new Error('commitment refused: /now must be an RFC 3339 time'), { errors: ['/now must be an RFC 3339 time'] });
  const rs = readList(files.responsibilities); const os = readList(files.occurrences);
  const used = new Set(rs.map((r) => r && r.id));
  let n = 1; while (used.has(`RR-CMT-${String(n).padStart(3, '0')}`)) n++;
  const id = `RR-CMT-${String(n).padStart(3, '0')}`;
  const due = isInstant(due_at) ? new Date(due_at).toISOString() : String(due_at);
  const date = due.slice(0, 10);
  const responsibility = {
    id, title, function: 'operations', owner, entity: 'internal', jurisdiction: 'unknown', timezone: 'UTC', source: `commitment:${ref}`,
    due_time: due.slice(11, 16), rule: { kind: 'one_off', date }, lead_time: 'PT0S',
    acceptance_evidence: evidence_expected || EVIDENCE[kind] || '', automation: { status: 'NOT_AUTOMATED', fallback_owner: owner },
    protected: false, commitment: { kind, ref },
  };
  const occurrence = {
    occurrence_id: occurrenceId(responsibility, date), responsibility_id: id, ready_at: Date.parse(now) < Date.parse(due) ? new Date(now).toISOString() : due,
    due_at: due, owner, state: 'scheduled', last_change_at: new Date(now).toISOString(),
  };
  const errors = [];
  if (n > 999) errors.push('/id no free RR-CMT number');
  if (!isInstant(due_at)) errors.push('/due_at must be an RFC 3339 time such as 2026-01-10T17:00:00Z');
  errors.push(...validateResponsibility(responsibility).errors.map((e) => `responsibility ${e}`));
  errors.push(...validateOccurrence(occurrence).errors.map((e) => `occurrence ${e}`));
  if (errors.length) throw Object.assign(new Error(`commitment refused: ${errors.join('; ')}`), { errors });
  writeJson(files.responsibilities, [...rs, responsibility]);
  writeJson(files.occurrences, [...os, occurrence]);
  return { responsibility, occurrence };
}

/**
 * The occurrences that rules owe and nobody has recorded: one per period that has opened (ready_at at or before now),
 * repeating rules looking back lookbackDays (as assess does), one-time dates always. A period already past its due time
 * is recorded as missed, with the reason, so it stays late until it is done or settled. Any record with the same id,
 * in any state, means the period has its record. Invalid responsibilities make nothing (assess reports them).
 */
export function dueOccurrences(responsibilities, occurrences, now, { lookbackDays = 35 } = {}) {
  if (!isInstant(now)) throw new Error('materialise refused: /now must be an RFC 3339 time');
  const t = Date.parse(now); const stamp = new Date(t).toISOString(); const out = [];
  const have = new Set((occurrences || []).filter((o) => o && typeof o === 'object').map((o) => o.occurrence_id));
  for (const r of responsibilities || []) {
    if (!validateResponsibility(r).valid) continue;
    const from = ['calendar', 'business_day'].includes(r.rule.kind) ? t - lookbackDays * 86400000 : -Infinity;
    const to = addDuration(t, r.lead_time) + 1; if (!Number.isFinite(to)) continue;
    for (const e of expectedDues(r, from, to)) {
      if (have.has(e.occurrence_id) || !(Date.parse(e.ready_at) <= t)) continue;
      const late = pastDue(Date.parse(e.due_at), t);
      const o = { occurrence_id: e.occurrence_id, responsibility_id: r.id, ready_at: e.ready_at, due_at: e.due_at, owner: r.owner, state: late ? 'missed' : 'scheduled', last_change_at: stamp, ...(late ? { change_reason: 'Recorded after its due time: no record existed when it fell due' } : {}) };
      if (validateOccurrence(o).valid) { out.push(o); have.add(o.occurrence_id); }
    }
  }
  return out;
}

/** dueOccurrences, appended to files.occurrences under the same lock as registerCommitment. Returns what was added. */
export function materialise(files, now = new Date().toISOString(), opts = {}) {
  return withLock(files.responsibilities, () => {
    const os = readList(files.occurrences); const add = dueOccurrences(readList(files.responsibilities), os, now, opts);
    if (add.length) writeJson(files.occurrences, [...os, ...add]);
    return add;
  });
}

/**
 * Live workers ({ id, description }) with no open registered record whose commitment ref matches their id.
 * Each is a dropped_unregistered exception: a task announced but never registered counts as dropped.
 * The live worker list must come from outside the workers (process table, session list), not their own claims.
 */
export function unregisteredWork(liveWorkers, responsibilities, occurrences) {
  const open = new Set((occurrences || []).filter((o) => o && isOpen(o)).map((o) => o.responsibility_id));
  const refs = new Set((responsibilities || []).filter((r) => r && r.commitment && open.has(r.id)).map((r) => r.commitment.ref));
  return (liveWorkers || []).filter((w) => w && !refs.has(w.id)).map((w) => ({
    kind: 'dropped_unregistered', level: 'action', occurrence_id: null, worker_id: w.id, description: w.description || null,
    detail: `live worker ${w.id} has no open registered commitment: a task announced but never registered counts as dropped`,
  }));
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const argv = process.argv.slice(2);
  const opt = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
  const files = { responsibilities: opt('responsibilities'), occurrences: opt('occurrences') };
  if (argv[0] === 'materialise' && files.responsibilities && files.occurrences) {
    try { console.log(JSON.stringify(materialise(files, opt('now')), null, 2)); } catch (e) { console.error(e.message); process.exit(1); }
    process.exit(0);
  }
  if (argv[0] !== 'add' || !files.responsibilities || !files.occurrences) {
    console.error('usage: commit.mjs materialise --responsibilities FILE --occurrences FILE [--now ISO]');
    console.error('usage: commit.mjs add --title T --owner P --due ISO --kind handoff|question|promise --ref REF --responsibilities FILE --occurrences FILE [--evidence TEXT] [--now ISO]');
    process.exit(2);
  }
  try {
    const out = registerCommitment({ title: opt('title'), owner: opt('owner'), due_at: opt('due'), kind: opt('kind'), ref: opt('ref'), evidence_expected: opt('evidence') }, files, opt('now'));
    console.log(JSON.stringify(out, null, 2));
  } catch (e) { console.error(e.message); process.exit(1); }
}
