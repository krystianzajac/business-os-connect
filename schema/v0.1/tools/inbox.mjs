// Agent inbox: "what structured requests are waiting for me?" Pure function over a source snapshot.
// Same trust rules as the alpha slice: attribution needs login AND stable user id in the directory.
//
//   node tools/inbox.mjs SNAPSHOT.json --principal agent:x --directory DIR.json [--lead agent:y] [--json [--untrusted]]
// DIR.json is what `directory.mjs alpha` prints: { principals: { id: [ { login, user_id, verified_at } ] }, holders: [...] }.
// Exit 3 if the source is stale.
import { readFileSync } from 'node:fs';
import { blocksIn, extract, validate, soleFinal } from './envelope.mjs';
import { isMain } from '../lib/main.js';

const MAX_SOURCE_AGE_MINUTES = 30;

/** Changed after posting, or not provably unchanged: the words may be somebody else's. */
const edited = (rec) => !(typeof rec.created_at === 'string' && typeof rec.updated_at === 'string' && Date.parse(rec.updated_at) === Date.parse(rec.created_at));

/**
 * Was `a` posted after `b`? true, false, or null when that cannot be known. Times are whole seconds, so a tie is decided only
 * inside one thread: a description comes first, then the comments by id.
 */
function later(a, b) {
  const [x, y] = [Date.parse(a.created_at), Date.parse(b.created_at)]; if (x !== y) return x > y;
  const [[ta, ca], [tb, cb]] = [a, b].map((r) => String(r.html_url ?? '').split('#')); if (!ta || ta !== tb) return null;
  if (!ca || !cb) return ca ? true : cb ? false : null;
  return a.id === b.id ? null : a.id > b.id;
}

/** verified | shared_transport | unverified, from the posting transport only (never the payload). */
function attribute({ user, created_at }, from, directory) {
  const is = (i) => i && (i.login === user.login || i.user_id === user.id);
  // Every holder counts, active or not: an account two principals hold is nobody's.
  const hits = [...new Set([...Object.entries((directory && directory.principals) || {}).filter(([, ids]) => Array.isArray(ids) && ids.some(is)).map(([p]) => p),
    ...(directory && Array.isArray(directory.holders) ? directory.holders : []).filter(is).map((h) => h.principal)])];
  if (hits.length > 1) return 'shared_transport';
  const own = directory && directory.principals && directory.principals[from];
  // The account must have been verified as theirs when the message was posted.
  const then = (t) => typeof t === 'string' && Date.parse(t) <= Date.parse(created_at);
  const exact = Array.isArray(own) && Number.isInteger(user.id) && own.some((i) => i && i.login === user.login && i.user_id === user.id && then(i.verified_at));
  return hits.length === 1 && hits[0] === from && exact ? 'verified' : 'unverified';
}

/**
 * Why the reader's own account cannot be verified now, or null. Its replies then prove nothing either way, so finished work
 * could not be told from new. Every transport must be theirs alone, one verified by now, and no post may carry its login with
 * another id, or its id with another login (a renamed account, or a wrong entry).
 */
function ownAccount(principal, directory, records, now) {
  const own = directory && directory.principals && Object.hasOwn(directory.principals, String(principal)) ? directory.principals[principal] : null;
  if (!Array.isArray(own) || !own.some((i) => i && Number.isInteger(i.user_id) && typeof i.verified_at === 'string' && Date.parse(i.verified_at) <= Date.parse(now))) return 'it has no verified account';
  const held = [...Object.entries(directory.principals).flatMap(([p, ids]) => (Array.isArray(ids) ? ids : []).map((i) => ({ ...i, principal: p }))), ...(Array.isArray(directory.holders) ? directory.holders : [])];
  if (own.some((i) => held.some((h) => h && h.principal !== principal && (h.login === i.login || h.user_id === i.user_id)))) return 'another entry holds its account';
  const part = ({ user: u }) => own.some((i) => i.login === u.login || i.user_id === u.id) && !own.some((i) => i.login === u.login && i.user_id === u.id);
  return records.some(part) ? 'posts carry its login or its id, but not both' : null;
}

/** expected_response is optional: without it, a reply, status or event awaits nothing; anything else is shown rather than lost. */
const awaits = (env) => (env.expected_response ? env.expected_response.kind !== 'none' : !['ACK', 'ACCEPT', 'REJECT', 'RESPONSE', 'RESULT', 'STATUS', 'EVENT'].includes(env.type));

const QUIET = ['ACK', 'ACCEPT', 'STATUS', 'EVENT'];
/** The replies that complete a request, by what it expects. Any other reply leaves it in progress. */
const COMPLETES = { result: ['RESULT', 'REJECT'], answer: ['RESPONSE', 'RESULT', 'REJECT'], decision: ['RESPONSE', 'ACCEPT', 'REJECT'], ack: ['ACK', 'ACCEPT', 'REJECT', 'RESPONSE', 'RESULT'] };
/** The format a request wants its result in, and why a RESULT does not meet it, or null. Both come from envelopes that passed validate(), so a name is a known one. */
const wants = (env) => env.expected_response?.result_format ?? null;
const misses = (env, reply) => (reply.type === 'RESULT' && wants(env) && reply.result?.format !== wants(env) ? `asked for ${wants(env)}, got ${reply.result?.format ?? 'no format'}` : null);
const ENDS = (env, reply) => !misses(env, reply) && (env.expected_response ? COMPLETES[env.expected_response.kind] || [] : ['RESULT', 'RESPONSE', 'REJECT']).includes(reply.type);
/** Payload-influenced text made safe to print: only allowed characters, and short. */
const plain = (s, ok, max) => String(s ?? '').replace(ok, '').slice(0, max);
export const reasonOf = (s) => plain(s, /[^\w /.:'",()-]/g, 160);
/**
 * Envelopes that cannot be read in one record: [{ reason, to, id }]. Only a reason, and the recipients and id the block
 * claims, leave here. They route a notice; nothing in an unreadable block is trusted or acted on.
 */
const tidyText = (body) => body.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/[\p{Cf}\u034f]/gu, '').replace(/[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/g, '-');
/** Every envelope marker, damaged or not. */
const marksIn = (text) => [...text.matchAll(/<\s*!\s*-+\s*connect[\s_-]*envelope(?![a-z0-9])/gi)];
const lines = (body) => body.replace(/\r\n?/g, '\n');
function unreadableIn(body) {
  const t = tidyText(lines(body)); const marks = marksIn(t);
  const claims = (n) => { const part = t.slice(marks[n].index, marks[n + 1] ? marks[n + 1].index : undefined).replace(/^[ \t>|-]+/gm, ''); let e = null; try { e = JSON.parse((/```json\s*\n([\s\S]*?)\n\s*```/.exec(part) || [])[1]); } catch { /* not readable */ }
    return { to: [e && e.to].flat().filter((x) => typeof x === 'string'), id: e && typeof e.message_id === 'string' ? e.message_id : null }; };
  const { envelope, error } = soleFinal(body) ? extract(lines(body)) : { error: marks.length > 1 ? 'more than one envelope: none was read' : 'not a single final envelope with an exact marker' };
  const v = error ? null : validate(envelope); const why = !v ? error : v.valid ? null : v.errors[0];
  return why === null ? [] : marks.map((_, n) => ({ ...claims(n), reason: reasonOf(why) || 'invalid envelope' }));
}

/**
 * Which requests my own post claims to answer, when it has the shape abos-post writes but its envelope is not valid. It ends
 * nothing; it only shows that they were started. JSON that does not parse claims nothing: no field is guessed from it.
 */
function claimed(body, principal) {
  const strings = (x) => [x].flat().filter((s) => typeof s === 'string'); const { envelope: e } = extract(lines(body));
  return e?.from === principal ? [{ from: e.from, to: strings(e.to), in_reply_to: strings(e.in_reply_to) }] : [];
}

const authorOf = (rec) => plain(rec.user.login, /[^\w.[\]-]/g, 60) || 'unknown';

/** Whether a row's sender is one the directory lets start `principal`. */
const mayWake = (directory, principal) => {
  const allowed = directory && directory.wake_from && Object.hasOwn(directory.wake_from, principal) ? directory.wake_from[principal] : []; // no list: nobody (the command line refuses to run without one)
  // A sender with an entry in wake.threads may start this principal only from the threads listed ("owner/repo#number"), and nobody
  // else may start it from those threads. A sender with no entry, on a thread nobody holds, is unrestricted.
  const bound = directory && directory.wake_threads && Object.hasOwn(directory.wake_threads, principal) ? directory.wake_threads[principal] : {};
  if (!bound || typeof bound !== 'object' || Array.isArray(bound)) return () => false; // a binding that is not a map starts nobody
  // GitHub names are not case sensitive: a thread is one thread whatever the case of its owner and repository.
  const canon = (s) => (typeof s === 'string' ? s.toLowerCase() : s); const listed = (l) => (Array.isArray(l) ? l.map(canon) : []);
  const held = new Set(Object.values(bound).flatMap(listed));
  const where = (i) => (Object.hasOwn(bound, i.from) ? Array.isArray(bound[i.from]) && typeof i.thread === 'string' && listed(bound[i.from]).includes(canon(i.thread)) : !held.has(canon(i.thread)));
  return (i) => Array.isArray(allowed) && allowed.includes(i.from) && where(i);
};

/** Open requests addressed to `principal`. Items carry envelope fields only, never message bodies. */
export function inbox(snapshot, { principal, directory, now, lead }) {
  const age = (Date.parse(now) - Date.parse(snapshot && snapshot.observed_at)) / 60000;
  const principals = (directory && typeof directory.principals === 'object' && directory.principals) || {};
  const list = snapshot && Array.isArray(snapshot.records) ? snapshot.records : null;
  const when = (x) => typeof x === 'string' && Number.isFinite(Date.parse(x)); const natural = (x) => Number.isInteger(x) && x > 0;
  // Every field the collector projects. An account GitHub no longer has is null in both parts, never in one.
  const account = (u) => u && typeof u === 'object' && !Array.isArray(u) && ((u.login === null && u.id === null) || (typeof u.login === 'string' && u.login !== '' && natural(u.id)));
  const whole = (r) => r && typeof r === 'object' && !Array.isArray(r) && natural(r.id) && typeof r.html_url === 'string' && r.html_url.startsWith('https://') && account(r.user) && when(r.created_at) && when(r.updated_at) && (typeof r.body === 'string' || r.body === null);
  const usable = (r) => r && typeof r === 'object' && r.user && typeof r.user === 'object' && typeof r.body === 'string';
  // Fresh only when the source is recent, every record is readable, and the directory knows who is asking.
  const source_ok = Number.isFinite(age) && age >= 0 && age <= MAX_SOURCE_AGE_MINUTES && !snapshot.read_error && !!list && list.every(whole) && Object.hasOwn(principals, String(principal));
  const records = (list || []).filter(usable)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  const unsure = ownAccount(principal, directory, records, now); const fresh_source = source_ok && !unsure;
  // An id counts only together with its sender. A copy is dropped only when the same account posted exactly the same message.
  const copies = new Set(); const parsed = []; const byId = new Map(); const loose = [];
  for (const rec of records) {
    // Only the one block abos-post appends is a message. Any other is listed as unreadable, and nothing more.
    const { envelope: env } = soleFinal(rec.body) ? extract(lines(rec.body)) : {};
    // My account, also before it was verified as mine: such a reply ends nothing, but its request has been seen.
    const mine = () => !unsure && directory.principals[principal].some((i) => i.login === rec.user.login && i.user_id === rec.user.id);
    if (!env || !validate(env).valid) { if (mine()) loose.push(...(soleFinal(rec.body) ? claimed(rec.body, principal) : blocksIn(rec.body).filter((b) => b && b.from === principal && validate(b).valid)).map((b) => ({ env: b, rec }))); continue; }
    const p = { env, rec, attribution: attribute(rec, env.from, directory), same: JSON.stringify([rec.user.id, rec.user.login, rec.body]) };
    if (p.attribution === 'verified' && edited(rec)) p.attribution = 'edited';
    if (p.attribution !== 'verified' && env.from === principal && mine()) loose.push(p);
    // Only now, so a clean copy is not dropped for one that was edited or posted before its account was verified.
    const copy = `${p.attribution} ${p.same}`; p.links = [rec.html_url];
    if (copies.has(copy)) { parsed.find((q) => `${q.attribution} ${q.same}` === copy).links.push(rec.html_url); continue; }
    copies.add(copy); parsed.push(p); byId.set(env.message_id, [...(byId.get(env.message_id) || []), p]);
  }
  // Only a later reply, attributed to `principal` and addressed to the sender, closes a message; a spoofed one cannot.
  const replies = parsed.filter((p) => p.env.from === principal && p.attribution === 'verified');
  const repliesTo = (id, rec, from) => replies.filter((p) => (p.env.in_reply_to || []).includes(id) && (from === undefined || p.env.to.includes(from)) && later(p.rec, rec) === true);
  const answered = (id, rec, from) => repliesTo(id, rec, from).length > 0;
  // When the sender used the id for more than one message before the reply, it answers the one whose link it names; with no such link, none.
  const meant = ({ env, rec, same, links }, reply) => {
    const rivals = parsed.filter((q) => q.env.from === env.from && q.env.message_id === env.message_id && ['verified', 'edited'].includes(q.attribution) && q.same !== same && later(q.rec, reply.rec) !== true);
    if (!rivals.length || links.includes(reply.env.subject_ref)) return 'this';
    return rivals.some((q) => q.links.includes(reply.env.subject_ref)) ? 'other' : 'unclear';
  };
  const repliesFor = (p) => repliesTo(p.env.message_id, p.rec, p.env.from);
  const ended = (p) => repliesFor(p).some((r) => meant(p, r) === 'this' && ENDS(p.env, r.env));
  // My own reply that was edited, predates my account's verification, or is not one final block, ends nothing, but the request it names was seen: it starts nothing either.
  const started = (p) => repliesFor(p).some((r) => meant(p, r) !== 'other') || loose.some((r) => (r.env.in_reply_to || []).includes(p.env.message_id) && r.env.to.includes(p.env.from) && later(r.rec, p.rec) === true);
  const reused = [...byId].filter(([, g]) => new Set(g.map((p) => p.same)).size > 1 && g.some(({ env }) => env.to.includes(principal)))
    .map(([message_id, g]) => ({ message_id, posts: g.map(({ rec, attribution }) => ({ author: authorOf(rec), attribution, created_at: rec.created_at, url: rec.html_url || null })) }));
  const t = Date.parse(now);
  // Only a verified sender makes an item or an unread outcome. Anything else is a notice, with none of its words.
  const sure = parsed.filter((p) => p.attribution === 'verified');
  const pending = sure.filter((p) => p.env.to.includes(principal) && awaits(p.env) && !ended(p))
    .map((p) => ({ started: started(p), ...p })).map(({ started, env, rec, attribution }) => ({ started, expires_at: env.expires_at,
      message_id: env.message_id, from: env.from, type: env.type, label: env.label ?? null, due: env.due ?? null,
      overdue: !!env.due && Date.parse(env.due) < t, created_at: rec.created_at, url: rec.html_url || null, ...(typeof rec.thread === 'string' ? { thread: rec.thread } : {}), attribution, ...(wants(env) ? { result_format: wants(env) } : {}),
    }));
  // Replied to but not finished: in progress, which starts nothing.
  const row = ({ started, expires_at, ...rest }) => rest;
  // An agent is started on items, so the directory says who may do that: wake.from of this principal.
  const may = mayWake(directory, principal); // From expires_at on, a request starts nobody, whoever sent it; it stays listed for follow-up. A time that cannot be read has passed.
  const over = (p) => p.expires_at !== undefined && !(Date.parse(p.expires_at) > t); const waiting = pending.filter((p) => !p.started && !over(p)).map(row);
  const expired = pending.filter((p) => !p.started && over(p)).map((p) => ({ ...row(p), expires_at: p.expires_at }));
  const items = waiting.filter(may); const no_wake = waiting.filter((i) => !may(i)); const in_progress = pending.filter((p) => p.started).map(row);
  // An outcome that expects no reply is still unread until its recipient acknowledges it (a verified reply naming its id).
  // A result in another format than my request named is shown as refused: it did not finish that request.
  // Only with the request it answers: mine, to its sender, posted before it and, when I used the id more than once, the one it names.
  const refusal = (p) => sure.filter((q) => q.env.from === principal && q.env.to.includes(p.env.from) && (p.env.in_reply_to || []).includes(q.env.message_id) && later(p.rec, q.rec) === true && meant(q, p) === 'this').map((q) => misses(q.env, p.env)).find(Boolean);
  const unread = sure.filter((p) => p.env.to.includes(principal) && !QUIET.includes(p.env.type) && !awaits(p.env) && !repliesFor(p).some((r) => meant(p, r) === 'this'))
    .map((p) => ({ ...p, refused: refusal(p) })).map(({ env, rec, attribution, refused }) => ({ message_id: env.message_id, from: env.from, type: env.type, label: env.label ?? null, created_at: rec.created_at, url: rec.html_url || null, ...(typeof rec.thread === 'string' ? { thread: rec.thread } : {}), attribution, ...(env.result ? { result_format: env.result.format } : {}), ...(refused ? { refused } : {}) }))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  // An edited one is shown whatever it says now, until a reply newer than the edit.
  const after = ({ env, rec }) => answered(env.message_id, rec, env.from) && (!edited(rec) || repliesTo(env.message_id, rec, env.from).some((r) => Date.parse(r.rec.created_at) > Date.parse(rec.updated_at)));
  const unverified = parsed.filter((p) => p.attribution !== 'verified' && p.env.to.includes(principal) && (edited(p.rec) || awaits(p.env) || !QUIET.includes(p.env.type)) && !after(p))
    .map(({ rec, attribution }) => ({ author: authorOf(rec), reason: attribution, url: rec.html_url || null, created_at: rec.created_at }));
  // A body nobody can decode names no recipient, so the lead is told, or everyone when no lead is set. Only that comment is affected.
  if (!lead || lead === principal) for (const rec of list || []) if (rec && rec.body_unreadable === true && rec.user && typeof rec.user === 'object') unverified.push({ author: authorOf(rec), reason: 'body cannot be read', url: rec.html_url || null, created_at: rec.created_at });
  const dueKey = (i) => (i.due ? Date.parse(i.due) : Infinity);
  for (const l of [items, no_wake]) l.sort((a, b) => (b.overdue - a.overdue) || (dueKey(a) - dueKey(b)) || String(a.created_at).localeCompare(String(b.created_at)));
  // A notice goes to the recipients the block names, if the directory knows any; otherwise to the lead, or to everyone when no lead is set.
  const known = (p) => Object.hasOwn(principals, p); const noticed = new Set(); const unreadable = [];
  for (const rec of records) {
    const url = rec.html_url || null; const key = url ?? rec; if (noticed.has(key)) continue;
    const mine = unreadableIn(rec.body).filter(({ to, id }) => { const named = to.filter(known); return (named.length ? named.includes(principal) : !lead || lead === principal) && !(id && answered(id, rec)); });
    if (!mine.length) continue;
    noticed.add(key);
    unreadable.push({ author: authorOf(rec), url, created_at: rec.created_at, reason: mine[0].reason });
  }
    // An incomplete read can be missing the reply that ends a request, so nothing runnable comes from it.
  if (!fresh_source) return { fresh_source, items: [], no_wake: [], in_progress: [], expired: [], withheld: pending.length, ...(unsure ? { reason: `own account cannot be verified: ${unsure}` } : {}), unread, unverified, unreadable, reused };
  return { fresh_source, items, no_wake, in_progress, expired, unread, unverified, unreadable, reused };
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const principal = opt('principal'); const file = argv[0];
  if (!file || file.startsWith('--') || !principal || !opt('directory')) { console.error('usage: inbox.mjs SNAPSHOT.json --principal agent:x --directory DIR.json [--json]'); process.exit(2); }
  const snapshot = JSON.parse(readFileSync(file, 'utf8'));
  const directory = JSON.parse(readFileSync(opt('directory'), 'utf8'));
  if (!(directory.wake_from && Object.hasOwn(directory.wake_from, principal))) { console.error(`inbox.mjs: the directory has no wake.from list for ${principal}: add one to its entry (an empty list means nobody may wake it). There is no default sender.`); process.exit(2); }
  const r = inbox(snapshot, { principal, directory, lead: opt('lead'), now: opt('now') || new Date().toISOString() });
  // A program that reads the JSON gets words only from senders who may wake it, and counts of everything else, unless it asks.
  if (argv.includes('--json')) { const may = r.reason ? () => false : mayWake(directory, principal); const other = (l) => l.filter((i) => !may(i)).length; const { no_wake, unverified, unreadable, reused, ...trusted } = r;
    console.log(JSON.stringify(argv.includes('--untrusted') ? r : { ...trusted, unread: r.unread.filter(may), unread_other: other(r.unread), in_progress: r.in_progress.filter(may), in_progress_other: other(r.in_progress), expired: r.expired.filter(may), expired_other: other(r.expired), no_wake: no_wake.length, unverified: unverified.length, unreadable: unreadable.length, reused: reused.length }, null, 2)); }
  else {
    if (!r.fresh_source) console.log(`SOURCE STALE OR UNAVAILABLE${snapshot.read_error ? ` (${String(snapshot.read_error).replace(/\n/g, ' ')})` : r.reason ? ` (${r.reason})` : ''}: this list may be incomplete. Do not read it as "nothing waiting".${r.withheld ? ` ${r.withheld} request${r.withheld === 1 ? '' : 's'} withheld.` : ''}`);
    if (r.items.length || !(r.unreadable.length + r.unread.length + r.reused.length + r.unverified.length + r.in_progress.length + r.no_wake.length + r.expired.length)) console.log(r.items.length ? ['DUE', 'FROM', 'TYPE', 'ID', 'ATTRIBUTION', 'URL'].join('\t') : `${r.fresh_source ? 'Nothing waiting' : 'No items found in the stale source'} for ${principal}.`);
    for (const i of r.items) console.log([`${i.overdue ? 'OVERDUE ' : ''}${i.due || '-'}`, i.from, i.type, i.message_id, i.attribution, i.url || '-'].join('\t'));
  }
  if (!argv.includes('--json')) for (const i of r.no_wake) console.log(['NO WAKE', `${i.overdue ? 'OVERDUE ' : ''}${i.due || '-'}`, i.from, i.type, i.message_id, i.attribution, i.url || '-'].join('\t'));
  if (!argv.includes('--json')) for (const i of r.expired) console.log(['EXPIRED', i.expires_at, i.from, i.type, i.message_id, i.attribution, i.url || '-'].join('\t'));
  if (!argv.includes('--json')) for (const u of r.unread) console.log(['UNREAD', u.created_at, u.from, u.type, u.message_id, u.attribution, u.url || '-', ...(u.refused ? [`REFUSED: ${u.refused}`] : [])].join('\t'));
  if (!argv.includes('--json')) for (const u of r.in_progress) console.log(['IN PROGRESS', u.due || '-', u.from, u.type, u.message_id, u.attribution, u.url || '-'].join('\t'));
  if (!argv.includes('--json')) for (const u of r.unverified) console.log(['UNVERIFIED', u.author, u.reason, u.url || '-'].join('\t'));
  if (!argv.includes('--json')) for (const u of r.reused) console.log(['REUSED ID', u.message_id, ...u.posts.map((p) => `${p.author} ${p.attribution} ${p.url || '-'}`)].join('\t'));
  if (!argv.includes('--json')) for (const u of r.unreadable) console.log(['UNREADABLE', u.author, u.reason, u.url || '-'].join('\t'));
  process.exit(r.fresh_source ? 0 : 3);
}
