// Unseen answers (RM-MC-012): answers an agent judges may not have reached the person who asked.
// One record per line of a private, append-only JSONL file; a later line with the same id replaces the earlier one.
//
//   node tools/unseen.mjs check FILE [--asker P]   (exit 1 when any line is unreadable, invalid, another asker's or a changed revision)
//   node tools/unseen.mjs morning FILE --asker P [--channel C ...] [--answers RECEIPTS.jsonl] [--now ISO] [--days N]
//        One gentle line for the morning summary when answers have been open N days or more (default 3); silent otherwise.
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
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
/** A time as the record's schema has it: RFC 3339, capital T, seconds, Z or +hh:mm, a real calendar day, no leap second. */
const TIME = /^(\d{4})-(\d\d)-(\d\d)T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
export function isTime(s) {
  const m = typeof s === 'string' ? TIME.exec(s) : null; if (!m) return false;
  const [y, mo, d] = [+m[1], +m[2], +m[3]]; const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1] && Number.isFinite(Date.parse(s));
}
/** Every time field of a receipt, as a class: `at` (when it was collected) is required, and each one present must be a time. */
export const RECEIPT_TIMES = Object.freeze(['at', 'tapped_at']);
const timesOk = (a) => Object.hasOwn(a, 'at') && RECEIPT_TIMES.every((k) => !Object.hasOwn(a, k) || isTime(a[k]));
/** The time of the person's action: tapped_at when the receipt has it, the collection time only when it has none. */
const tapTime = (a) => Date.parse(Object.hasOwn(a, 'tapped_at') ? a.tapped_at : a.at);

/**
 * A receipt typed well enough to be read: an object with a string id of an unseen answer, a non-empty string answer, every time field
 * valid (RECEIPT_TIMES: `at` required, `tapped_at` when present, never one standing in for the other when damaged), a string
 * occurrence_id naming that id and a day (id@YYYY-MM-DD), and, when present, a principal asker and a string via. Nothing is coerced.
 */
export function receiptShape(a) {
  if (a === null || typeof a !== 'object' || Array.isArray(a)) return false;
  return typeof a.id === 'string' && /^UA-[A-Z]{3}-\d{3}$/.test(a.id) && typeof a.answer === 'string' && a.answer.trim() !== '' && timesOk(a)
    && typeof a.occurrence_id === 'string' && a.occurrence_id.startsWith(`${a.id}@`) && /^\d{4}-\d\d-\d\d$/.test(a.occurrence_id.slice(a.id.length + 1))
    && (!Object.hasOwn(a, 'asker') || (typeof a.asker === 'string' && /^(human|agent|service):[a-z0-9][a-z0-9-]{1,62}$/.test(a.asker))) && (!Object.hasOwn(a, 'via') || typeof a.via === 'string');
}

export function applyTaps(records, answers, { asker, channels = [] } = {}) {
  const when = tapTime;
  // An explicit asker always wins: one that names anybody else refuses the receipt, whatever its channel. A listed channel stands in only
  // for a receipt that names no asker at all.
  const theirs = (a) => typeof asker === 'string' && (Object.hasOwn(a, 'asker') ? a.asker === asker : typeof a.via === 'string' && channels.includes(a.via));
  const last = new Map();
  for (const a of Array.isArray(answers) ? answers : []) {
    if (!receiptShape(a) || !Object.hasOwn(TAPS, a.answer) || !theirs(a)) continue; // typed first: nothing is looked up or joined before it is a string
    const k = `${a.id} ${a.occurrence_id}`; const was = last.get(k); if (!was || when(a) >= when(was)) last.set(k, a);
  }
  return records.map((r) => { const t = r.asker === asker ? last.get(`${r.id} ${revisionOf(r)}`) : null; return t && when(t) >= Date.parse(r.answered_at) ? { ...r, state: TAPS[t.answer] } : r; });
}

/**
 * A receipt line that may be about an unseen answer but cannot be used: not a JSON object, no string id, or an id starting UA- that fails
 * receiptShape (the check applyTaps makes). Receipts of other kinds, such as card answers, are not damaged.
 */
export function damaged(a) {
  if (a === null || typeof a !== 'object' || Array.isArray(a) || typeof a.id !== 'string') return true;
  return a.id.startsWith('UA-') && !receiptShape(a); // the same check applyTaps makes, so a warned row is never applied and an applied row is never warned
}
const DAY = 86400e3;
/** One line of the asker's words: no control or invisible characters, at most 80 characters. */
const said = (s) => { const t = String(s).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim(); return t.length > 80 ? `${t.slice(0, 79).trimEnd()}...` : t; };

/**
 * The morning summary's line about answers open for `days` days or more, after taps; null when there are none. When the file has a
 * bad line, the line says so instead of staying silent: what could not be read is never taken for an answer that was seen.
 */
export function morningLine(text, answers, now, days = 3, { asker, channels = [] } = {}) {
  const { records, errors } = readLog(text, { asker }); const at = Date.parse(now);
  const old = applyTaps(records, answers, { asker, channels }).filter((r) => r.state === 'open' && at - Date.parse(r.answered_at) >= days * DAY).sort((a, b) => Date.parse(a.answered_at) - Date.parse(b.answered_at));
  const bad = errors.length ? ` ${errors.length === 1 ? 'One entry' : `${errors.length} entries`} in the list could not be read.` : '';
  if (!old.length) return bad ? `Answers you haven't seen:${bad}` : null;
  const where = "Answers you haven't seen, in Mission Control";
  const head = old.length === 1 ? `One answer from ${days} or more days ago may not have reached you: "${said(old[0].question)}". It is under ${where}.` : `${old.length} answers from ${days} or more days ago may not have reached you, the oldest "${said(old[0].question)}". They are under ${where}.`;
  return head + bad;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [cmd, file] = process.argv.slice(2);
  const opt = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
  if (cmd === 'check' && file) {
    let text; try { text = readFileSync(file, 'utf8'); } catch (e) { console.error(`unseen: cannot read ${file} (${e.code || e.message})`); process.exit(1); }
    const r = readLog(text, { asker: opt('asker') }); console.log(JSON.stringify({ records: r.records.length, open: r.records.filter((x) => x.state === 'open').length, errors: r.errors }, null, 2)); process.exit(r.errors.length ? 1 : 0);
  }
  if (cmd === 'morning' && file) {
    const now = opt('now', new Date().toISOString()); const days = Number(opt('days', 3)); const asker = opt('asker');
    const channels = process.argv.flatMap((x, i) => (process.argv[i - 1] === '--channel' ? [x] : []));
    if (!Number.isFinite(Date.parse(now)) || !(days > 0) || typeof asker !== 'string') { console.error('unseen: --asker is needed, --now must be a time and --days a positive number'); process.exit(2); }
    let text; try { text = readFileSync(file, 'utf8'); } catch (e) { console.log("Answers you haven't seen: the list could not be read."); console.error(`unseen: cannot read ${file} (${e.code || e.message})`); process.exit(1); }
    let answers = []; let doubt = '';
    if (opt('answers')) {
      try { answers = readFileSync(opt('answers'), 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }); } catch (e) { answers = []; doubt = `the taps could not be read (${e.code || e.message})`; }
      const bad = answers.filter(damaged).length; answers = answers.filter((a) => !damaged(a)); if (bad) doubt = `${bad === 1 ? 'one tap' : `${bad} taps`} could not be read`;
    }
    const line = morningLine(text, answers, now, days, { asker, channels });
    if (line) console.log(doubt ? `${line} Some of your taps could not be read, so some of these may be answered already.` : line);
    if (doubt) console.error(`unseen: ${doubt}; the line may name answers already acknowledged`);
    process.exit(doubt || readLog(text, { asker }).errors.length ? 1 : 0);
  }
  console.error('usage: unseen.mjs check FILE [--asker P] | morning FILE --asker P [--channel C ...] [--answers FILE] [--now ISO] [--days N]'); process.exit(2);
}
