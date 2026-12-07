// Unseen answers (RM-MC-012): answers an agent judges may not have reached the person who asked.
// One record per line of a private, append-only JSONL file; a later line with the same id replaces the earlier one.
//
//   node tools/unseen.mjs check FILE [--asker P]   (exit 1 when any line is unreadable, invalid, another asker's or a changed revision)
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const here = new URL('..', import.meta.url).pathname;
const load = (f) => JSON.parse(readFileSync(join(here, 'schemas', f), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
addFormats(ajv); ajv.addSchema(load('vocabulary.schema.json'));
const schemaCheck = ajv.compile(load('unseen-answer.schema.json'));

/** What a tap in Mission Control says, and the state it leads to. Any other answer changes nothing. */
export const TAPS = Object.freeze({ 'Got it': 'seen', 'Ask again': 'followup', 'Not needed': 'dropped' });

/** Errors for one record; empty when it is valid. Never throws. */
export function validateRecord(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return ['/ record must be an object'];
  const errors = schemaCheck(r) ? [] : schemaCheck.errors.map((e) => `${e.instancePath || '/'} ${e.message}`);
  if (!errors.length && Date.parse(r.answered_at) < Date.parse(r.asked_at)) errors.push('/answered_at is before asked_at');
  return errors;
}

/** Every field but the state is the answer's one revision: a later line for an id may change only its state. */
const FIXED = ['asker', 'asked_at', 'question', 'answer_short', 'answer_ref', 'answered_at', 'agent', 'why_logged'];
/** The revision a receipt must name: the id and the UTC day the answer was given (the answers route's occurrence_id). */
export const revisionOf = (r) => `${r.id}@${new Date(r.answered_at).toISOString().slice(0, 10)}`;

/**
 * Reads a store's text. Returns { records, errors }: the latest valid record per id, in file order of their last line, and one
 * entry per line that could not be read or is invalid ({ line, errors }). A bad line is reported, never skipped quietly.
 * A store holds one asker's answers: `asker` when given, else the first valid record's; a record for anybody else is an error.
 * A later line that changes anything but the state of an id is an error, and the earlier revision stands.
 */
export function readLog(text, { asker } = {}) {
  const latest = new Map(); const errors = []; let owner = asker;
  String(text).split('\n').forEach((raw, i) => {
    if (!raw.trim()) return;
    let r; try { r = JSON.parse(raw); } catch { errors.push({ line: i + 1, errors: ['not JSON'] }); return; }
    const e = validateRecord(r); if (e.length) { errors.push({ line: i + 1, errors: e }); return; }
    if (owner === undefined) owner = r.asker;
    if (r.asker !== owner) { errors.push({ line: i + 1, errors: [`/asker ${r.asker} is not this store's asker`] }); return; }
    const was = latest.get(r.id); const moved = was ? FIXED.filter((k) => JSON.stringify(was[k]) !== JSON.stringify(r[k])) : [];
    if (moved.length) { errors.push({ line: i + 1, errors: moved.map((k) => `/${k} changed: only the state of an answer may change`) }); return; }
    latest.delete(r.id); latest.set(r.id, r);
  });
  return { records: [...latest.values()], errors };
}

/**
 * Applies receipts (Mission Control's answers.jsonl rows: { id, answer, at, tapped_at?, occurrence_id?, via?, asker? }). A receipt
 * counts only when it is bound to the record's asker, who must be `asker`: by its own `asker` field, which always wins (any other
 * value, or a malformed one, refuses it), or, only when it names no asker, by a `via` channel listed in `channels`, which the caller
 * lists only for a channel that serves this asker alone; and to the answer's revision (its
 * occurrence_id is revisionOf the record), and was made after the answer was given. The latest such receipt sets the state.
 * Returns new records, each still valid for validateRecord; the input is not changed.
 */
export function applyTaps(records, answers, { asker, channels = [] } = {}) {
  const when = (a) => Date.parse(typeof a.tapped_at === 'string' ? a.tapped_at : a.at);
  // An explicit asker always wins: one that names anybody else refuses the receipt, whatever its channel. A listed channel stands in only
  // for a receipt that names no asker at all.
  const theirs = (a) => typeof asker === 'string' && (Object.hasOwn(a, 'asker') ? a.asker === asker : typeof a.via === 'string' && channels.includes(a.via));
  const last = new Map();
  for (const a of Array.isArray(answers) ? answers : []) {
    if (!a || typeof a !== 'object' || typeof a.id !== 'string' || !Object.hasOwn(TAPS, a.answer) || !Number.isFinite(when(a)) || !theirs(a)) continue;
    const k = `${a.id} ${a.occurrence_id}`; const was = last.get(k); if (!was || when(a) >= when(was)) last.set(k, a);
  }
  return records.map((r) => { const t = r.asker === asker ? last.get(`${r.id} ${revisionOf(r)}`) : null; return t && when(t) >= Date.parse(r.answered_at) ? { ...r, state: TAPS[t.answer] } : r; });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [cmd, file] = process.argv.slice(2);
  const opt = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
  if (cmd === 'check' && file) {
    let text; try { text = readFileSync(file, 'utf8'); } catch (e) { console.error(`unseen: cannot read ${file} (${e.code || e.message})`); process.exit(1); }
    const r = readLog(text, { asker: opt('asker') }); console.log(JSON.stringify({ records: r.records.length, open: r.records.filter((x) => x.state === 'open').length, errors: r.errors }, null, 2)); process.exit(r.errors.length ? 1 : 0);
  }
  console.error('usage: unseen.mjs check FILE [--asker P]'); process.exit(2);
}
