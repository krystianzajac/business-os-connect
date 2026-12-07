// Agent heartbeats (RM-MC-013): is every agent alive and well? One record every 5 minutes per agent, sent by the business's
// own doctor to the business's own Mission Control. Nothing here knows any one deployment: hosts, keys and threads are configuration.
//
//   node tools/heartbeat.mjs check FILE                    one record per line; exit 1 when any line is invalid
//   node tools/heartbeat.mjs sign KEY_FILE < BODY          prints the X-BOS-Signature value for that exact body
//   node tools/heartbeat.mjs from-thread COMMENTS.json --author LOGIN:ID --agents ID,ID --log RECEIPTS.jsonl
//       GitHub issue comments in; admitted receipts appended to the receipts log in one atomic replace; exit 1 when any was refused
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync, rmdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseInstant, isInstant } from '../lib/instant.js';

const here = new URL('..', import.meta.url).pathname;
const load = (f) => JSON.parse(readFileSync(join(here, 'schemas', f), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
addFormats(ajv); ajv.addSchema(load('vocabulary.schema.json'));
const schemaCheck = ajv.compile(load('heartbeat.schema.json'));

/** How often a heartbeat is sent, and how far the sender's clock may be from the receiver's. */
export const EVERY_MS = 5 * 60e3;
export const CLOCK_SKEW_MS = 5 * 60e3;
/** The largest body the receiver reads. */
export const MAX_BODY = 4096;
/** The prefix of a heartbeat line in a GitHub thread. */
export const LINE_PREFIX = 'bos-heartbeat v0.1 ';

/** The receiver's own words for each diagnostic code. A sender never supplies text: only a code from this list. */
export const ISSUE_TEXT = Object.freeze({
  sign_in_expired: 'The model sign-in has expired',
  model_error: 'The model service returned an error',
  proxy_blocked: 'The proxy refused the model service',
  no_reply: 'The canary got no reply in time',
  wrong_reply: 'The canary got the wrong reply',
  slow_reply: 'Replies are slow',
  not_running: 'The agent is not running',
  crash_loop: 'The agent keeps restarting',
  gateway_down: 'The chat gateway people use is not connected',
  canary_not_run: 'The canary has not run',
  resources_low: 'The machine is short of disk or memory',
  other: 'Another problem: ask the doctor',
});

/** Errors for one record; empty when it is valid. Never throws. */
export function validateHeartbeat(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return ['/ record must be an object'];
  if (!schemaCheck(r)) return schemaCheck.errors.map((e) => `${e.instancePath || '/'} ${e.message}`);
  // Every time goes through the one strict parser (lib/instant.js), the same file Mission Control uses: the schema's own date-time
  // format is looser (it takes a space or a lower-case t), so it never decides alone.
  const errors = []; const t = (s) => (s === null ? null : parseInstant(s));
  for (const [k, v] of [['/sent_at', r.sent_at], ['/canary/checked_at', r.canary.checked_at], ['/last_ok_at', r.last_ok_at]]) if (v !== null && !isInstant(v)) errors.push(`${k} must be an RFC 3339 time with seconds and a zone`);
  if (errors.length) return errors;
  if (r.status === 'ok' && r.canary.result !== 'pass') errors.push('/status ok needs a canary that passed');
  if (r.status === 'ok' && r.issue !== null) errors.push('/issue must be null when status is ok');
  if (r.status !== 'ok' && r.issue === null) errors.push(`/issue must name a code when status is ${r.status}`);
  if (r.canary.result === 'pass' && t(r.last_ok_at) !== t(r.canary.checked_at)) errors.push('/last_ok_at must be the time of the canary that passed');
  if (r.canary.result !== 'not_run' && r.canary.checked_at === null) errors.push('/canary/checked_at is needed when the canary ran');
  if (r.canary.checked_at !== null && t(r.canary.checked_at) > t(r.sent_at)) errors.push('/canary/checked_at is after sent_at');
  if (r.last_ok_at !== null && t(r.last_ok_at) > t(r.sent_at)) errors.push('/last_ok_at is after sent_at');
  return errors;
}

/**
 * The one admission rule for every transport: a valid record, for an agent this sender may speak for, sent within 5 minutes of
 * the receiver's receipt time, and newer than the last record admitted for that agent (lastSentAt, from the receipts log).
 * Returns null when admitted, or { status, reason }.
 */
export function admit(r, { receivedAt, agents, lastSentAt = {} }) {
  const errors = validateHeartbeat(r); if (errors.length) return { status: 422, reason: errors[0] };
  if (!Array.isArray(agents) || !agents.includes(r.agent)) return { status: 403, reason: 'this sender may not speak for this agent' };
  if (!isInstant(receivedAt)) return { status: 500, reason: 'the receipt time cannot be read' };
  if (!(Math.abs(parseInstant(r.sent_at) - parseInstant(receivedAt)) <= CLOCK_SKEW_MS)) return { status: 422, reason: 'sent_at is more than 5 minutes from the receipt time' };
  if (!lastSentAt || typeof lastSentAt !== 'object') return { status: 500, reason: 'the ordering history cannot be read' };
  const last = Object.hasOwn(lastSentAt, r.agent) ? lastSentAt[r.agent] : undefined;
  if (last !== undefined && !isInstant(last)) return { status: 500, reason: 'the ordering history cannot be read' };
  if (last !== undefined && !(parseInstant(r.sent_at) > parseInstant(last))) return { status: 409, reason: 'not newer than the last admitted heartbeat' };
  return null;
}

/** The signature header value for these exact body bytes: HMAC-SHA256 with the key, as sha256=<hex>. */
export function sign(body, secret) {
  return `sha256=${createHmac('sha256', Buffer.from(secret)).update(Buffer.from(body)).digest('hex')}`;
}

/**
 * The receiving route's decision for one POST. keys: { [keyId]: { secret, agents: [principal ids it may speak for] } }, from the
 * deployment's own secret store. lastSentAt: the last admitted sent_at per agent, read in the same transaction that stores the receipt.
 * Returns { ok: true, receipt } or { ok: false, status, reason }. The reason never repeats the body or the key.
 */
export function acceptPost({ body, keyId, signature, keys, now, lastSentAt = {} }) {
  const no = (status, reason) => ({ ok: false, status, reason });
  const bytes = Buffer.from(typeof body === 'string' ? body : '');
  if (typeof body !== 'string' || !bytes.length) return no(400, 'empty body');
  if (bytes.length > MAX_BODY) return no(413, 'body too large');
  const key = typeof keyId === 'string' && keys && Object.hasOwn(keys, keyId) ? keys[keyId] : null;
  if (!key || typeof key.secret !== 'string' || !key.secret) return no(401, 'unknown key');
  const want = Buffer.from(sign(bytes, key.secret)); const got = Buffer.from(typeof signature === 'string' ? signature : '');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return no(401, 'bad signature');
  let r; try { r = JSON.parse(body); } catch { return no(400, 'not JSON'); }
  if (!isInstant(now)) return no(500, 'the receiver clock cannot be read');
  const receivedAt = new Date(parseInstant(now)).toISOString();
  if (!validateHeartbeat(r).length && r.key_ref !== `hmac:${keyId}`) return no(403, 'key_ref does not name the key that signed it');
  const refused = admit(r, { receivedAt, agents: key.agents, lastSentAt }); if (refused) return no(refused.status, refused.reason);
  return { ok: true, receipt: { received_at: receivedAt, via: key.forwarder ? 'forward' : 'api', heartbeat: r } };
}

/** The one line a doctor posts in a GitHub thread when it cannot reach the route. */
export function threadLine(record) {
  const e = validateHeartbeat(record); if (e.length) throw new Error(`invalid heartbeat: ${e[0]}`);
  return `${LINE_PREFIX}${JSON.stringify(record)}`;
}

/**
 * Receipts from one GitHub thread's comments (REST shape: id, user.login, user.id, body, created_at, updated_at), under the same
 * admission rule as the POST route. Only the one expected account (login and id), for the agents it is authorised for, never
 * edited, one line, key_ref naming that App (github:<login without [bot]>). GitHub's created_at is the receipt time. Comments are
 * read oldest first, so a replayed or older line is refused. Returns { receipts, errors, lastSentAt } (lastSentAt updated, input
 * unchanged); errors name the comment id and the rule, never the text. seen: comment ids already admitted, skipped without an error.
 */
export function fromThread(comments, { author, agents, lastSentAt = {}, seen = new Set() } = {}) {
  const receipts = []; const errors = []; const last = { ...lastSentAt };
  const slug = String(author?.login ?? '').replace(/\[bot\]$/, '');
  const list = (Array.isArray(comments) ? comments : []).filter((c) => typeof c?.body === 'string' && c.body.trim().startsWith(LINE_PREFIX));
  const at = (c) => (isInstant(c.created_at) ? parseInstant(c.created_at) : -Infinity);
  list.sort((a, b) => at(a) - at(b) || Number(a.id) - Number(b.id));
  for (const c of list) {
    const body = c.body.trim(); const bad = (why) => errors.push({ comment: c?.id ?? null, error: why });
    // The comment id is what the stored receipt is keyed by: without a readable one there is nothing to store.
    const id = (Number.isSafeInteger(c.id) && c.id > 0) || (typeof c.id === 'string' && /^[1-9]\d*$/.test(c.id)) ? String(c.id) : null;
    if (id === null) { bad('no readable comment id'); continue; }
    if (seen.has(id)) continue; // admitted on an earlier read of the thread
    if (c.user?.login !== author?.login || String(c.user?.id) !== String(author?.id)) { bad('not from the expected account'); continue; }
    if (c.updated_at !== c.created_at) { bad('edited after posting'); continue; }
    if (!isInstant(c.created_at)) { bad('no readable posting time'); continue; }
    if (/[\n\r]/.test(body)) { bad('more than one line'); continue; }
    let r; try { r = JSON.parse(body.slice(LINE_PREFIX.length)); } catch { bad('not JSON'); continue; }
    if (!validateHeartbeat(r).length && r.key_ref !== `github:${slug}`) { bad('key_ref does not name the posting App'); continue; }
    const receivedAt = new Date(parseInstant(c.created_at)).toISOString();
    const refused = admit(r, { receivedAt, agents, lastSentAt: last }); if (refused) { bad(refused.reason); continue; }
    last[r.agent] = r.sent_at; receipts.push({ received_at: receivedAt, via: 'thread', comment: id, heartbeat: r });
  }
  return { receipts, errors, lastSentAt: last };
}

const RECEIPT_KEYS = { api: ['heartbeat', 'received_at', 'via'], forward: ['heartbeat', 'received_at', 'via'], thread: ['comment', 'heartbeat', 'received_at', 'via'] };
/** A stored receipt exactly as ingest writes it: known transport, its own keys only, a receiver time, a thread's comment id, a valid heartbeat. */
export function validReceipt(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.via !== 'string' || !Object.hasOwn(RECEIPT_KEYS, r.via)) return false;
  if (JSON.stringify(Object.keys(r).sort()) !== JSON.stringify(RECEIPT_KEYS[r.via])) return false;
  if (!isInstant(r.received_at)) return false;
  if (r.via === 'thread' && !(typeof r.comment === 'string' && /^\d+$/.test(r.comment))) return false;
  return validateHeartbeat(r.heartbeat).length === 0;
}

/**
 * The last admitted sent_at per agent, and the thread comments already admitted, from the receipts log's text. The log is the one
 * record of what was admitted, so it must be read whole: any nonblank line that is not a valid receipt (validReceipt) throws,
 * naming the line, and nothing may be admitted against it.
 * An empty text is a new log.
 */
export function lastFromLog(text) {
  const last = {}; const seen = new Set();
  String(text).split('\n').forEach((raw, i) => {
    if (!raw.trim()) return;
    const damaged = () => { throw new Error(`the receipts log is damaged at line ${i + 1}: nothing is admitted until it is repaired`); };
    let r; try { r = JSON.parse(raw); } catch { damaged(); }
    if (!validReceipt(r)) damaged();
    if (r.via === 'thread') seen.add(r.comment);
    const h = r.heartbeat;
    if (!last[h.agent] || parseInstant(h.sent_at) > parseInstant(last[h.agent])) last[h.agent] = h.sent_at;
  });
  return { lastSentAt: last, seen };
}

/**
 * Admits and stores in one step: under a lock, reads the log, takes each agent's last admitted sent_at from it, lets admitFn decide
 * (it gets { lastSentAt, seen }, returns { receipts, errors }), then replaces the log with the old text plus the new lines in one rename.
 * A crash leaves the old log or the new one, never half; two writers never interleave. A missing file is a new, empty log; any
 * other read error, or a damaged log, throws before admitFn runs and leaves the file as it was. Returns what admitFn returned.
 */
export function ingest(logFile, admitFn) {
  const lock = `${logFile}.lock`;
  try { mkdirSync(lock); } catch { throw new Error('the receipts log is being written by another process'); }
  try {
    let text = ''; try { text = readFileSync(logFile, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const out = admitFn(lastFromLog(text));
    if (out.receipts.length) {
      const next = `${text}${text && !text.endsWith('\n') ? '\n' : ''}${out.receipts.map((x) => JSON.stringify(x)).join('\n')}\n`;
      // The one invariant: nothing is written that the reader would refuse on the next load. The new text goes through the exact
      // reader used on load (lastFromLog, which applies validReceipt to every line) before it may replace the log.
      try { lastFromLog(next); } catch { throw new Error('refused to write: a receipt would not pass the reader used on load; the log is unchanged'); }
      const tmp = `${logFile}.${process.pid}.tmp`;
      writeFileSync(tmp, next, { flush: true });
      renameSync(tmp, logFile);
    }
    return out;
  } finally { rmdirSync(lock); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [cmd, file, ...rest] = process.argv.slice(2);
  const opt = (n) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
  const read = (f) => { try { return readFileSync(f, 'utf8'); } catch (e) { console.error(`heartbeat: cannot read ${f} (${e.code || e.message})`); process.exit(2); } };
  if (cmd === 'check' && file) {
    const errors = []; let n = 0;
    read(file).split('\n').forEach((raw, i) => { if (!raw.trim()) return; n += 1; let r; try { r = JSON.parse(raw); } catch { errors.push({ line: i + 1, errors: ['not JSON'] }); return; } const e = validateHeartbeat(r); if (e.length) errors.push({ line: i + 1, errors: e }); });
    console.log(JSON.stringify({ records: n, errors }, null, 2)); process.exit(errors.length ? 1 : 0);
  }
  if (cmd === 'sign' && file) { const secret = read(file).trim(); if (!secret) { console.error('heartbeat: empty key file'); process.exit(2); } console.log(sign(readFileSync(0), secret)); process.exit(0); }
  if (cmd === 'from-thread' && file) {
    const m = /^(.+):(\d+)$/.exec(opt('author') ?? ''); const agents = (opt('agents') ?? '').split(',').filter(Boolean); const log = opt('log');
    if (!m || !agents.length || !log) { console.error('heartbeat: --author LOGIN:ID, --agents ID,ID and --log FILE are required'); process.exit(2); }
    let comments; try { comments = JSON.parse(read(file)); } catch { console.error('heartbeat: comments file is not JSON'); process.exit(2); }
    let r; try { r = ingest(log, (state) => fromThread(comments, { author: { login: m[1], id: m[2] }, agents, ...state })); } catch (e) { console.error(`heartbeat: ${e.message}`); process.exit(2); }
    console.log(JSON.stringify({ admitted: r.receipts.length }));
    for (const e of r.errors) console.error(`heartbeat: comment ${e.comment}: ${e.error}`);
    process.exit(r.errors.length ? 1 : 0);
  }
  console.error('usage: heartbeat.mjs check FILE | sign KEY_FILE < BODY | from-thread COMMENTS.json --author LOGIN:ID --agents ID,ID --log FILE'); process.exit(2);
}
