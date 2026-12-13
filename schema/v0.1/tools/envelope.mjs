// connect-schema v0.1, profile info-v0: validate, render and extract message envelopes.
//
// The envelope is a CLAIM. Identity is established by the receiving adapter from the
// transport (for example the GitHub login it actually observed) and checked against a
// verified directory supplied by the adapter, never taken from the payload.
//
//   node tools/envelope.mjs validate <envelope.json> [--received <received.json>]
//   node tools/envelope.mjs render <envelope.json>     (Markdown block to embed in a comment)
//   node tools/envelope.mjs extract <comment.md>       (structured block -> JSON)
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isInstant } from '../lib/instant.js';

const here = fileURLToPath(new URL('..', import.meta.url));
const load = (f) => JSON.parse(readFileSync(join(here, 'schemas', f), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, verbose: true });
addFormats(ajv);
ajv.addSchema(load('vocabulary.schema.json'));
const schemaCheck = ajv.compile(load('envelope.schema.json'));
// The result formats, by name. A name from a message is only looked up here, never made into a path.
const formats = new Map(readdirSync(join(here, 'schemas/results')).filter((f) => f.endsWith('.schema.json')).sort().map((f) => [f.slice(0, -'.schema.json'.length), ajv.compile(load(`results/${f}`))]));
const unknownFormat = `is not a known result format (known: ${[...formats.keys()].join(', ')})`;

/** What is wrong with a result's data, naming the field. The reader prints these, so they hold the format's own words and never the message's. */
function resultErrors({ format, data }) {
  const check = formats.get(format); if (!check) return [`/result/format ${unknownFormat}`];
  const raw = JSON.stringify(data); if (raw.includes('```') || hasMarker(raw)) return ['/result/data must not contain a code fence or an envelope marker'];
  if (check(data)) return [];
  return check.errors.filter((e) => e.keyword !== 'if').map((e) => { const at = `/result/data${e.instancePath}`;
    if (e.keyword === 'required') return `${at}/${e.params.missingProperty} is missing`;
    if (e.keyword === 'additionalProperties') return `${at} has a field outside the format (allowed: ${Object.keys(e.parentSchema?.properties ?? {}).join(', ')})`;
    if (e.keyword === 'enum') return `${at} must be one of ${e.params.allowedValues.join(', ')}`;
    return `${at} ${e.message}`; });
}

/**
 * Validate an envelope. `received` is the trusted adapter context:
 *   { transport_identity: string, directory: { [principalId]: string[] } }
 * where the directory lists the transport identities verified for each principal.
 * Returns { valid, errors, authenticated }. Never throws on malformed input.
 */
export function validate(env, received) {
  const errors = [];
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    return { valid: false, errors: ['/ envelope must be a JSON object'], authenticated: false };
  }
  if (!schemaCheck(env)) for (const e of schemaCheck.errors) errors.push(`${e.instancePath || '/'} ${e.message}`);
  // The schema's date-time also takes a space, a lower-case t or z, and more: a time is the one strict form (lib/instant.js).
  for (const k of ['created_at', 'due', 'expires_at']) if (typeof env[k] === 'string' && !isInstant(env[k])) errors.push(`/${k} must be an RFC 3339 time such as 2026-01-10T11:55:00Z`);
  if (typeof env.created_at === 'string' && typeof env.expires_at === 'string' && !(Date.parse(env.expires_at) > Date.parse(env.created_at))) errors.push('/expires_at must be after created_at');
  if (typeof env.created_at === 'string' && typeof env.due === 'string' && !(Date.parse(env.due) > Date.parse(env.created_at))) errors.push('/due must be after created_at');
  const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
  if (isObject(env.result) && isObject(env.result.data)) errors.push(...resultErrors(env.result));
  if (isObject(env.expected_response) && env.expected_response.result_format !== undefined && !formats.has(env.expected_response.result_format)) errors.push(`/expected_response/result_format ${unknownFormat}`);
  if (Array.isArray(env.in_reply_to) && env.in_reply_to.includes(env.message_id)) errors.push('/in_reply_to must not reference itself');
  if (Array.isArray(env.to) && env.to.includes(env.from)) errors.push('/to must not include the sender');

  let authenticated = false;
  if (received !== undefined) {
    const allowed = received && received.directory && received.directory[env.from];
    if (!received || typeof received.transport_identity !== 'string') errors.push('received: transport_identity missing from trusted context');
    else if (!Array.isArray(allowed)) errors.push(`received: sender ${env.from} is not in the verified directory`);
    else if (!allowed.includes(received.transport_identity)) errors.push(`received: transport identity ${received.transport_identity} is not mapped to ${env.from} (possible spoof)`);
    else authenticated = true;
  }
  return { valid: errors.length === 0, errors, authenticated: authenticated && errors.length === 0 };
}

const OPEN = '<!-- connect-envelope v0.1 -->';

/** Render an envelope as a fenced JSON block for embedding in a Markdown comment. */
export function render(env) {
  return `${OPEN}\n\`\`\`json\n${JSON.stringify(env, null, 2)}\n\`\`\``;
}

/** Extract the structured envelope block from a comment. Returns { envelope } or { error }. */
export function extract(markdown) {
  if (typeof markdown !== 'string') return { error: 'input is not text' };
  markdown = markdown.replace(/\r\n?/g, '\n'); // a comment edited on the web comes back with CRLF
  const i = markdown.indexOf(OPEN);
  if (i < 0) return { error: 'no connect-envelope block' };
  const m = markdown.slice(i + OPEN.length).match(/^\s*```json\n([\s\S]*?)\n```/);
  if (!m) return { error: 'malformed connect-envelope block' };
  try { return { envelope: JSON.parse(m[1]) }; } catch { return { error: 'envelope block is not valid JSON' }; }
}

/** The text with look-alikes undone: HTML-escaped brackets, invisible characters and other dashes. */
const tidyText = (t) => t.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/[\p{Cf}\u034f]/gu, '').replace(/[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/g, '-');
/** Every envelope marker in a text, damaged or not, with its position in the tidied text. */
const markers = (t) => [...t.matchAll(/<\s*!\s*-+\s*connect[\s_-]*envelope(?![a-z0-9])/gi)];
export const hasMarker = (text) => markers(tidyText(text)).length > 0;

/** What a Markdown text leaves open at its end, so that a block placed after it would sit inside it; null when nothing. */
export function leavesOpen(text) {
  const run = (re) => { let open = null; const out = [];
    for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
      const m = re.exec(line);
      if (open) { if (m && m[1][0] === open[0] && m[1].length >= open.length && !m[2].trim()) open = null; continue; }
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) { open = m[1]; continue; }
      out.push(line);
    }
    return { open, rest: out.join('\n') }; };
  // Fences inside lists or quotes end with them, so a text must be closed both with and without counting indented ones.
  const strict = run(/^(`{3,}|~{3,})(.*)$/); if (strict.open || run(/^ {0,3}(`{3,}|~{3,})(.*)$/).open) return 'a code fence';
  const t = strict.rest; const after = (a, b) => t.lastIndexOf(a) > t.lastIndexOf(b);
  if (after('<!--', '-->') || after('<?', '?>') || after('<![CDATA[', ']]>')) return 'an HTML comment';
  for (const tag of ['pre', 'script', 'style', 'textarea', 'code', 'blockquote', 'details', 'table', 'template', 'xmp']) {
    let depth = 0; for (const m of t.matchAll(new RegExp(`<(/?)${tag}(?=[\\s>/]|$)`, 'gi'))) depth = m[1] ? Math.max(0, depth - 1) : depth + 1;
    if (depth) return `<${tag}>`;
  }
  return null;
}
/** The shape abos-post writes: exactly one marker in the comment, exact, after a blank line, its block last, inside nothing. */
export function soleFinal(body) {
  const t = body.replace(/\r\n?/g, '\n'); const at = t.indexOf(OPEN);
  if (at < 0 || markers(tidyText(t)).length !== 1) return false;
  const before = t.slice(0, at);
  return (before === '' || /\n[ \t]*\n$/.test(before)) && /^\n```json\n(?:(?!```)[^\n]*\n)+```\s*$/.test(t.slice(at + OPEN.length)) && leavesOpen(before) === null;
}
/** Every block that follows a marker, whatever it sits in. For telling a recipient that something is there, never for acting on. */
export function blocksIn(body) {
  const t = tidyText(body.replace(/\r\n?/g, '\n')); const m = markers(t);
  return m.flatMap((x) => { const part = t.slice(x.index).replace(/^[ \t>|-]+/gm, ''); try { return [JSON.parse((/```json\s*\n([\s\S]*?)\n```/.exec(part) || [])[1])]; } catch { return []; } });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
const [cmd, ...args] = isMain ? process.argv.slice(2) : [];
if (cmd === 'validate') {
  const env = JSON.parse(readFileSync(args[0], 'utf8'));
  const ri = args.indexOf('--received');
  const r = validate(env, ri > 0 ? JSON.parse(readFileSync(args[ri + 1], 'utf8')) : undefined);
  console.log(JSON.stringify(r, null, 2)); process.exit(r.valid ? 0 : 1);
} else if (cmd === 'render') {
  // Refuse to render an invalid envelope, so an invalid message cannot be posted by accident.
  const env = JSON.parse(readFileSync(args[0], 'utf8')); const r = validate(env);
  if (!r.valid) { console.error(`refusing to render invalid envelope:\n  ${r.errors.join('\n  ')}`); process.exit(1); }
  console.log(render(env));
} else if (cmd === 'extract') {
  const r = extract(readFileSync(args[0], 'utf8')); console.log(JSON.stringify(r, null, 2)); process.exit(r.envelope ? 0 : 1);
} else if (cmd === 'text') {
  // Text that will carry an envelope may hold no marker of its own, and may leave nothing open around the block.
  const t = readFileSync(args[0], 'utf8'); const open = leavesOpen(t);
  if (hasMarker(t)) { console.error('contains an envelope marker'); process.exit(1); }
  if (open) { console.error(`leaves ${open} open`); process.exit(1); }
  console.log('ok'); // the caller takes silence as a refusal
} else if (cmd) {
  console.error('usage: envelope.mjs validate|render|extract|text ...'); process.exit(2);
}
