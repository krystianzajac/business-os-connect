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
//
// A duty that a job already performs closes itself: the job settles its own period, with evidence, as its last step.
//   node tools/commit.mjs settle --occurrence ID --evidence URL|OWNER/REPO@COMMIT --responsibilities FILE --occurrences FILE [--now ISO]
// Prints the settled record. Exit 1 and write nothing when it is not in scope (see settle below).
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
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

/** Evidence a reader can open: an https link without a sign-in in it, or owner/repo@ and the full commit. */
const isEvidence = (v) => {
  if (typeof v !== 'string' || v.length > 300) return false;
  if (/^[A-Za-z0-9][\w.-]*\/[\w.-]+@[0-9a-f]{40}$/.test(v)) return true;
  if (!/^https:\/\/[^\s/]\S*$/.test(v)) return false;
  try { const u = new URL(v); return !u.username && !u.password; } catch { return false; }
};
/** Open states a finished job may close. Blocked, awaiting_authority and unknown need a person first. */
const SETTLES = ['scheduled', 'due', 'running', 'missed'];

/**
 * Set one occurrence to completed, with evidence, under the same lock. In scope only: a valid responsibility that is
 * AUTOMATED and not protected, and its one record, valid, in a state in SETTLES, whose period has opened and whose
 * dispatch key no other record uses. Anything else throws
 * and writes nothing. The same evidence again returns the record unchanged, so a job may safely run twice.
 * Declared limits: it checks the form of the evidence, not what is behind it, and it cannot tell which job is calling.
 */
export function settle(id, ref, files, now = new Date().toISOString()) {
  const refuse = (why) => { throw new Error(`settle refused: ${why}`); };
  if (!isInstant(now)) refuse('/now must be an RFC 3339 time');
  if (!isEvidence(ref)) refuse('evidence must be an https link, or owner/repo@ and the full 40-character commit');
  return withLock(files.responsibilities, () => {
    const os = readList(files.occurrences); const at = os.flatMap((o, i) => (o && o.occurrence_id === id ? [i] : []));
    if (!at.length) refuse(`no record ${id}: run materialise first, and check the date`);
    if (at.length > 1) refuse(`${at.length} records share ${id}`);
    const o = os[at[0]]; const rs = readList(files.responsibilities).filter((r) => r && r.id === o.responsibility_id);
    if (!rs.length) refuse(`unknown responsibility ${o.responsibility_id}`);
    if (rs.length > 1) refuse(`more than one responsibility ${o.responsibility_id}`);
    const [r] = rs; const v = validateResponsibility(r);
    if (!v.valid) refuse(`responsibility ${r.id} is invalid: ${v.errors.join('; ')}`);
    if (r.automation.status !== 'AUTOMATED') refuse(`${r.id} is ${r.automation.status}: no job performs it, so a person closes it`);
    if (r.protected) refuse(`${r.id} is protected: a person closes it`);
    const was = validateOccurrence(o); if (!was.valid) refuse(`the record is invalid, so a person corrects it first: ${was.errors.join('; ')}`);
    const runs = o.dispatch_key ? os.filter((x) => x && x.dispatch_key === o.dispatch_key).length : 1;
    if (runs > 1) refuse(`dispatch_key ${o.dispatch_key} is used by ${runs} records: a person finds out which run finished`);
    if (o.state === 'completed') {
      if ((Array.isArray(o.evidence) ? o.evidence : []).some((e) => e && e.ref === ref)) return o;
      refuse(`${id} is already completed, without this evidence`);
    }
    if (!SETTLES.includes(o.state)) refuse(`${id} is in state ${o.state}, which a job cannot close`);
    if (Date.parse(now) < Date.parse(o.ready_at)) refuse(`${id} is not open until ${o.ready_at}`);
    const stamp = new Date(now).toISOString();
    const done = { ...o, state: 'completed', evidence: [...(o.evidence || []), { ref, observed_at: stamp }], last_change_at: stamp };
    const errors = validateOccurrence(done).errors; if (errors.length) refuse(errors.join('; '));
    writeJson(files.occurrences, os.map((x, i) => (i === at[0] ? done : x)));
    return done;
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

// The real path: node resolves a symbolic link for import.meta.url but not for argv[1].
const isMain = process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  const argv = process.argv.slice(2);
  const opt = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
  const files = { responsibilities: opt('responsibilities'), occurrences: opt('occurrences') };
  if (argv[0] === 'materialise' && files.responsibilities && files.occurrences) {
    try { console.log(JSON.stringify(materialise(files, opt('now')), null, 2)); } catch (e) { console.error(e.message); process.exit(1); }
    process.exit(0);
  }
  const value = (k) => { const v = opt(k); return v && !v.startsWith('--') ? v : undefined; };
  if (argv[0] === 'settle' && files.responsibilities && files.occurrences && value('occurrence') && value('evidence')) {
    try { console.log(JSON.stringify(settle(value('occurrence'), value('evidence'), files, opt('now')), null, 2)); } catch (e) { console.error(e.message); process.exit(1); }
    process.exit(0);
  }
  if (argv[0] !== 'add' || !files.responsibilities || !files.occurrences) {
    console.error('usage: commit.mjs materialise --responsibilities FILE --occurrences FILE [--now ISO]');
    console.error('usage: commit.mjs settle --occurrence ID --evidence URL|OWNER/REPO@COMMIT --responsibilities FILE --occurrences FILE [--now ISO]');
    console.error('usage: commit.mjs add --title T --owner P --due ISO --kind handoff|question|promise --ref REF --responsibilities FILE --occurrences FILE [--evidence TEXT] [--now ISO]');
    process.exit(2);
  }
  try {
    const out = registerCommitment({ title: opt('title'), owner: opt('owner'), due_at: opt('due'), kind: opt('kind'), ref: opt('ref'), evidence_expected: opt('evidence') }, files, opt('now'));
    console.log(JSON.stringify(out, null, 2));
  } catch (e) { console.error(e.message); process.exit(1); }
}
