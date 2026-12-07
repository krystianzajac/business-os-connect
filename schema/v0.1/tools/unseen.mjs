// Unseen answers (RM-MC-012): answers an agent judges may not have reached the person who asked.
// One record per line of a private, append-only JSONL file; a later line with the same id replaces the earlier one.
//
//   node tools/unseen.mjs check FILE        (exit 1 when any line is unreadable or invalid)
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

/**
 * Reads the file's text. Returns { records, errors }: the latest valid record per id, in file order of their last line, and
 * one entry per line that could not be read or is invalid ({ line, errors }). A bad line is reported, never skipped quietly.
 */
export function readLog(text) {
  const latest = new Map(); const errors = [];
  String(text).split('\n').forEach((raw, i) => {
    if (!raw.trim()) return;
    let r; try { r = JSON.parse(raw); } catch { errors.push({ line: i + 1, errors: ['not JSON'] }); return; }
    const e = validateRecord(r); if (e.length) { errors.push({ line: i + 1, errors: e }); return; }
    latest.delete(r.id); latest.set(r.id, r);
  });
  return { records: [...latest.values()], errors };
}

/**
 * Applies taps from the answers record (Mission Control's answers.jsonl rows: { id, answer, at, tapped_at? }). The latest tap
 * on an id, made after its answer was given, sets its state. Returns new records; the input is not changed.
 */
export function applyTaps(records, answers) {
  const when = (a) => Date.parse(typeof a.tapped_at === 'string' ? a.tapped_at : a.at);
  const last = new Map();
  for (const a of Array.isArray(answers) ? answers : []) {
    if (!a || typeof a !== 'object' || typeof a.id !== 'string' || !Object.hasOwn(TAPS, a.answer) || !Number.isFinite(when(a))) continue;
    const was = last.get(a.id); if (!was || when(a) >= when(was)) last.set(a.id, a);
  }
  return records.map((r) => { const t = last.get(r.id); return t && when(t) >= Date.parse(r.answered_at) ? { ...r, state: TAPS[t.answer], state_by: 'tap' } : r; });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [cmd, file] = process.argv.slice(2);
  if (cmd === 'check' && file) {
    let text; try { text = readFileSync(file, 'utf8'); } catch (e) { console.error(`unseen: cannot read ${file} (${e.code || e.message})`); process.exit(1); }
    const r = readLog(text); console.log(JSON.stringify({ records: r.records.length, open: r.records.filter((x) => x.state === 'open').length, errors: r.errors }, null, 2)); process.exit(r.errors.length ? 1 : 0);
  }
  console.error('usage: unseen.mjs check FILE'); process.exit(2);
}
