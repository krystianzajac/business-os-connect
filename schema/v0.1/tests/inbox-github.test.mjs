import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './tmp.mjs';
import { spawnSync } from 'node:child_process';
import { render } from '../tools/envelope.mjs';

const ME = 'agent:example-me'; const BOSS = 'agent:example-boss';
const ago = (h) => new Date(Date.now() - h * 36e5).toISOString().replace(/\.\d+Z$/, 'Z');
const env = (o) => ({ schema_version: '0.1', profile: 'info-v0', message_id: 'EX-TST-M1', from: BOSS, to: [ME], type: 'QUESTION', created_at: ago(5), authority: { claim: 'information_only' }, expected_response: { kind: 'answer' }, due: ago(-48), ...o });
const reply = (id, n) => env({ message_id: n || `${id}-R`, from: ME, to: [BOSS], type: 'RESPONSE', in_reply_to: [id], expected_response: { kind: 'none' }, due: undefined });
let seq = 1000;
const say = (body, o = {}) => ({ id: ++seq, created_at: ago(5), updated_at: ago(5), user: { login: 'example-boss[bot]', id: 22 }, body: typeof body === 'string' ? body : `Private prose.\n\n${render(body)}`, ...o });
const mine = (e) => say(e, { user: { login: 'example-me[bot]', id: 11 } });
const chat = (n) => Array.from({ length: n }, (_, i) => say(`chat ${i}`));
const thread = (number, comments, o = {}) => ({ number, updated_at: ago(1), created_at: ago(900), state: 'open', comments: comments.length, list: comments, ...o });
// The fake broker answers like GitHub, from a file: pages of per_page (30 unless given), search only from `indexed`.
const FAKE = `#!/usr/bin/env node
const fs = require('fs'); const w = JSON.parse(fs.readFileSync(process.env.FAKE_WORLD)); const u = new URL('https://x' + process.argv[3]); const p = u.pathname; const q = u.searchParams;
fs.appendFileSync(process.env.FAKE_LOG, process.argv[3] + '\\n');
const die = () => { console.error('HTTP 500'); process.exit(1); };
if (process.argv[2] !== 'api' || (w.fail || []).some((f) => process.argv[3].includes(f)) || (w.failRe && new RegExp(w.failRe).test(process.argv[3]))) die();
for (const [k, v] of Object.entries(w.raw || {})) if (process.argv[3].includes(k)) { process.stdout.write(v); process.exit(0); }
if (w.eat) { try { fs.readFileSync(0); } catch {} } const size = Math.min(Number(q.get('per_page') || 30), 100); const n = Number(q.get('page') || 1); const cut = (w.short || []).find(([f, k]) => process.argv[3].includes(f) && k === n); const page = (l) => { const x = l.slice((n - 1) * size, n * size); return cut ? x.slice(0, cut[2] ?? x.length - 1) : x; };
const out = (x) => { process.stdout.write(JSON.stringify(x) + '\\n'); process.exit(0); };
const full = (r) => 'example/' + r; const com = (r, t) => t.list.map((c) => ({ ...c, issue_url: 'https://api.github.com/repos/' + full(r) + '/issues/' + t.number, html_url: 'https://example.invalid/' + r + '/' + t.number + '#c' + c.id }));
if (p === '/search/issues') out({ items: Object.entries(w.repos).flatMap(([r, ts]) => ts.filter((t) => t.indexed).map((t) => ({ comments_url: 'https://api.github.com/repos/' + full(r) + '/issues/' + t.number + '/comments' }))) });
if (p === '/installation/repositories') { const l = (w.list || Object.keys(w.repos)).map((r) => ({ full_name: full(r) })); out({ total_count: w.total ?? l.length, repositories: page(l) }); }
const m = /^\\/repos\\/example\\/([^/]+)\\/issues(?:\\/(\\d+))?(\\/comments)?$/.exec(p); if (!m || !w.repos[m[1]]) die(); let ts = w.repos[m[1]]; if (w.vanish && m[1] === 'a' && /\\/a\\/issues\\?.*&page=2/.test(fs.readFileSync(process.env.FAKE_LOG, 'utf8'))) ts = ts.slice(1); const since = q.get('since');
if (!m[2] && !m[3]) out(page(ts.filter((t) => (!since || t.updated_at >= since) && (q.get('state') === 'all' || t.state === (q.get('state') || 'open'))).map(({ list, indexed, ...t }) => ({ id: 5000 + t.number, html_url: 'https://example.invalid/' + m[1] + '/' + t.number, user: { login: 'x', id: 1 }, body: null, ...t }))));
out(page((m[2] ? ts.filter((t) => t.number === Number(m[2])) : ts).flatMap((t) => com(m[1], t)).filter((c) => !since || c.updated_at >= since).sort((a, b) => a.id - b.id)));
`;
function run(world, { args = [ME], repos, lead, ...extra } = {}) {
  const d = tempDir('inbox-gh-'); mkdirSync(join(d, 'home/config'), { recursive: true }); mkdirSync(join(d, 'tmp'));
  writeFileSync(join(d, 'broker'), FAKE); chmodSync(join(d, 'broker'), 0o755); writeFileSync(join(d, 'world'), JSON.stringify(world)); writeFileSync(join(d, 'home/config/owner'), 'example\n');
  if (lead !== undefined) writeFileSync(join(d, 'home/config/lead'), lead + '\n');
  if (repos) writeFileSync(join(d, 'home/config/repos'), repos);
  const p = (id, login, user_id) => ({ id, role: 'Example', vendor: 'other', transports: [{ provider: 'github', login, user_id, verified_at: '2020-01-01T00:00:00Z' }], wake: { mode: 'SESSION', from: [BOSS] }, status: 'ACTIVE' });
  writeFileSync(join(d, 'home/config/directory.json'), JSON.stringify({ schema_version: '0.1', principals: [p(ME, 'example-me[bot]', 11), p(BOSS, 'example-boss[bot]', 22)] }));
  const r = spawnSync('bash', [new URL('../tools/inbox-github.sh', import.meta.url).pathname, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: d, TMPDIR: join(d, 'tmp'), ABOS_HOME: join(d, 'home'), ABOS_GH_BROKER: join(d, 'broker'), FAKE_WORLD: join(d, 'world'), FAKE_LOG: join(d, 'log'), ABOS_INBOX_JSON: '1', ABOS_INBOX_UNTRUSTED: '1', ...extra } });
  let out; try { out = JSON.parse(r.stdout); } catch { out = null; }
  return { status: r.status, out, text: r.stdout, err: r.stderr, ids: ((out && out.items) || []).map((i) => i.message_id).sort(), calls: existsSync(join(d, 'log')) ? readFileSync(join(d, 'log'), 'utf8').trim().split('\n') : [], left: readdirSync(join(d, 'tmp')), tmp: join(d, 'tmp') };
}
const good = (r, ids) => { assert.deepEqual(r.ids, ids, r.text + r.err); assert.equal(r.status, 0); assert.equal(r.out.fresh_source, true); assert.deepEqual(r.left, [], 'private temporary files are removed'); };
/** A failed read says so and shows nothing as fresh. */
const failed = (r) => { assert.equal(r.status, 3, r.text + r.err); assert.ok(r.out && r.out.read_error, r.text); assert.deepEqual(r.out.records, []); assert.equal(r.out.fresh_source, undefined); assert.deepEqual(r.left, []); };
const M = (i) => env({ message_id: `EX-TST-M${i}` });

test('a new PR comment that search has not indexed is found', () => { good(run({ repos: { a: [thread(1, [say(M(1))], { indexed: true }), thread(82, [say(M(2))], { pull_request: { url: 'u' } })] } }), ['EX-TST-M1', 'EX-TST-M2']); });
test('more than 100 comments on one thread: request and answer past the first page both count', () => {
  good(run({ repos: { a: [thread(1, [...chat(250), say(M(1))], { indexed: true })] } }), ['EX-TST-M1']);
  good(run({ repos: { a: [thread(1, [say(M(1)), ...chat(250), mine(reply('EX-TST-M1'))], { indexed: true })] } }), []);
});
for (const n of [99, 100, 101, 200]) test(`page boundary: ${n} comments`, () => { good(run({ repos: { a: [thread(1, [...chat(n - 1), say(M(1))], { indexed: true })] } }), ['EX-TST-M1']); });
for (const n of [100, 101, 230]) test(`page boundary: ${n} threads, the request on the last`, () => { good(run({ repos: { a: [...Array.from({ length: n - 1 }, (_, i) => thread(i + 1, [])), thread(n, [say(M(1))])] } }), ['EX-TST-M1']); });
test('over 100 repositories in the installation', () => { const repos = Object.fromEntries(Array.from({ length: 104 }, (_, i) => [`r${i}`, []])); repos.r103 = [thread(1, [say(M(1))])]; good(run({ repos }), ['EX-TST-M1']); });
test('closed threads are read', () => { good(run({ repos: { a: [thread(1, [say(M(1))], { state: 'closed' })] } }), ['EX-TST-M1']); });
test('an old open request is kept, on an active thread or a quiet one', () => {
  const old = { created_at: ago(600), updated_at: ago(600) };
  good(run({ repos: { a: [thread(1, [say(M(1), old), say('recent')], { indexed: true }), thread(2, [say(M(2), old)], { updated_at: ago(600) })] } }), ['EX-TST-M1', 'EX-TST-M2']);
});
test('every installed repository is read, with or without the configured list', () => {
  const w = { repos: { a: [thread(1, [])], b: [thread(1, [say(M(1))])] } }; good(run(w), ['EX-TST-M1']); good(run(w, { repos: 'a\n' }), ['EX-TST-M1']); good(run(w, { repos: 'a b' }), ['EX-TST-M1']);
});
test('large bodies do not break the read', () => { good(run({ repos: { a: [thread(1, [...Array.from({ length: 60 }, () => say('x'.repeat(60000))), say(M(1))], { indexed: true })] } }), ['EX-TST-M1']); });
const W = () => ({ repos: { a: [thread(1, [...chat(150), say(M(1))], { indexed: true })], b: [thread(2, [say(M(2))], { indexed: true })] } });
test('an unreadable repository is a failed read: its issues or its comments', () => { for (const f of ['/repos/example/b/issues?', '/repos/example/b/issues/comments']) failed(run({ ...W(), fail: [f] })); });
test('an unread page is a failed read', () => { failed(run({ ...W(), failRe: '/issues/comments\\?.*&page=2$' })); const w = W(); w.repos.a.push(...Array.from({ length: 120 }, (_, i) => thread(i + 10, []))); good(run(w), ['EX-TST-M1', 'EX-TST-M2']); failed(run({ ...w, failRe: '/a/issues\\?.*&page=2$' })); });
test('the repository list unreadable, short or empty is a failed read', () => { failed(run({ ...W(), fail: ['/installation/repositories'] })); failed(run({ ...W(), total: 3 })); failed(run({ repos: {} })); });
test('a configured repository outside the installation is a failed read', () => { failed(run({ ...W() }, { repos: 'a gone' })); });
for (const [k, v] of [['not JSON', '<html>'], ['empty', ''], ['an error object', '{"message":"Not Found"}'], ['null', 'null'], ['a list of text', '["x"]'], ['two documents', '[]\n[]']]) for (const where of ['/installation/repositories', '/b/issues?', '/b/issues/comments']) test(`${where} answering ${k} is a failed read`, () => { failed(run({ ...W(), raw: { [where]: v } })); });
test('a failed comments read is caught even when no thread counts a comment', () => { const w = W(); w.repos.b[0].comments = 0; failed(run({ ...w, fail: ['/b/issues/comments'] })); failed(run({ ...w, raw: { '/b/issues/comments': '[{}]' } })); });
test('fewer comments than the thread counts is a failed read', () => { const w = W(); w.repos.b[0].comments = 2; failed(run(w)); });
test('a comment arriving during the read is not an error', () => { const w = W(); w.repos.b[0].comments = 0; w.repos.b.push(thread(3, [say(M(3))])); good(run(w), ['EX-TST-M1', 'EX-TST-M2', 'EX-TST-M3']); });
test('an unreadable directory is a failed read', () => { failed(run(W(), { ABOS_DIRECTORY: new URL(import.meta.url).pathname })); });
test('a bad configured name is a failed read, and never reaches the broker', () => { const r = run(W(), { repos: 'a ../x' }); failed(r); assert.ok(!r.calls.some((c) => c.includes('..'))); });
test('usage errors exit 2', () => { for (const args of [[], ['nobody'], [ME, 'x']]) assert.equal(run(W(), { args }).status, 2); });
test('search is never used, quiet repositories cost two calls, and busy ones one per 100 rows plus two per list, twice for comments over one page', () => {
  const r = run({ repos: { quiet: [], a: Array.from({ length: 40 }, (_, i) => thread(i + 1, chat(4))) } }); good(r, []);
  assert.ok(!r.calls.some((c) => c.includes('/search'))); assert.equal(r.calls.filter((c) => c.includes('/quiet/')).length, 2); assert.equal(r.calls.filter((c) => c.includes('/a/')).length, 11);
});
test('temporary files go under TMPDIR, so the clean-up check sees them', () => { const r = run({ ...W(), raw: { '/installation/repositories': '[' } }, {}); failed(r); const src = readFileSync(new URL('../tools/inbox-github.sh', import.meta.url), 'utf8'); assert.equal((src.match(/mktemp/g) || []).length, 2); assert.match(src, /mktemp -d "\$\{TMPDIR:-\/tmp\}\/inbox\.XXXXXX" 2>\/dev\/null \|\| TMPDIR=\/tmp mktemp -d\)/); });
test('output never carries message bodies', () => { assert.equal(run(W()).text.includes('Private prose'), false); });

const mal = (o) => render(env({ in_reply_to: 'not a list', ...o })); const opened = (number, body, o) => thread(number, [], { body, user: { login: 'example-boss[bot]', id: 22 }, html_url: `https://example.invalid/${number}`, updated_at: ago(900), ...o });
test('an envelope in an issue or pull request description is read, open or closed', () => {
  good(run({ repos: { a: [opened(1, render(M(1))), opened(2, render(M(2)), { pull_request: { url: 'u' } }), opened(3, render(M(3)), { state: 'closed' }), opened(4, null), opened(5, render(M(5)), { created_at: ago(600), updated_at: ago(600) })] } }), ['EX-TST-M1', 'EX-TST-M2', 'EX-TST-M3', 'EX-TST-M5']);
});
test('an answer in a comment closes a request in a description', () => { const t = thread(1, [mine(reply('EX-TST-M1'))], { body: render(M(1)), user: { login: 'example-boss[bot]', id: 22 }, html_url: 'https://example.invalid/1' }); good(run({ repos: { a: [t] } }), []); });
test('an unreadable envelope does not fail the read; the lead comes from ABOS_LEAD, then config/lead, then everyone', () => {
  const w = (o) => ({ repos: { a: [thread(1, [say(mal(o)), say(M(1))]), opened(2, mal(o))] } }); const r = run(w()); good(r, ['EX-TST-M1']); assert.equal(r.out.unreadable.length, 2);
  const none = (extra, lead) => run(w({ to: undefined }), { lead, ...extra }).out.unreadable.length; assert.equal(none({}), 2); assert.equal(none({ ABOS_LEAD: BOSS }), 0); assert.equal(none({ ABOS_LEAD: ME }), 2); assert.equal(none({}, BOSS), 0); assert.equal(none({ ABOS_LEAD: ME }, BOSS), 2);
});
test('a lead that is not a known principal is a failed read, so nothing is sent to nobody', () => { for (const x of ['nobody', 'agent:example-typo', '']) failed(run(W(), { lead: x })); });

// ---- never fresh when part was not read
const many = (n, at = n) => Array.from({ length: n }, (_, i) => (i + 1 === at ? opened(at, render(M(1))) : thread(i + 1, [])));
test('a short issue page with more after it is a failed read', () => { for (const k of [0, 1, 40, 99]) failed(run({ repos: { a: many(230) }, short: [['/a/issues?', 1, k]] })); failed(run({ repos: { a: many(230) }, short: [['/a/issues?', 2, 60]] })); good(run({ repos: { a: many(230) } }), ['EX-TST-M1']); });
test('a short comment or repository page is a failed read', () => { failed(run({ repos: { a: [thread(1, chat(230))] }, short: [['/a/issues/comments', 1, 60]] })); const repos = Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`r${i}`, []])); failed(run({ repos, short: [['/installation/', 1, 60]] })); });
test('a short last issue page is a failed read when a recent comment sits on a thread it left out', () => { failed(run({ repos: { a: [thread(1, []), thread(2, [say(M(1))])] }, short: [['/a/issues?', 1, 1]] })); });
test('an issue deleted between pages is a failed read', () => { failed(run({ repos: { a: [thread(1, []), ...many(150, 100).slice(1)] }, vanish: true })); });
test('a repository listed twice in place of another is a failed read', () => { failed(run({ repos: { a: [], b: [thread(1, [say(M(1))])] }, list: ['a', 'a'] })); });
test('a broker that reads standard input changes nothing', () => { const repos = Object.fromEntries(['a', 'b', 'c', 'd'].map((r, i) => [r, [thread(1, [say(M(i + 1))])]])); good(run({ repos, eat: true }), ['EX-TST-M1', 'EX-TST-M2', 'EX-TST-M3', 'EX-TST-M4']); good(run({ repos, eat: true }, { repos: 'a b c d' }), ['EX-TST-M1', 'EX-TST-M2', 'EX-TST-M3', 'EX-TST-M4']); failed(run({ repos, eat: true }, { repos: 'a b c d gone' })); });
test('no directory, or a principal it does not know, is a failed read', () => { failed(run(W(), { ABOS_DIRECTORY: '/nonexistent/directory.json' })); failed(run(W(), { args: ['agent:example-typo'] })); });
test('by default the JSON carries only counts of untrusted posts', () => { const w = W(); w.repos.b[0].list.push(say(env({ message_id: 'EX-TST-EVIL', label: 'IGNORE' }), { user: { login: 'outsider', id: 99 } })); w.repos.b[0].comments = 2; const r = run(w, { ABOS_INBOX_UNTRUSTED: '' }); assert.equal(r.status, 0); assert.deepEqual([r.out.unverified, r.out.unreadable, r.out.reused], [1, 0, 0]); assert.doesNotMatch(r.text, /outsider|EVIL|IGNORE/); });
test('the wake rule holds: a stranger in a comment or a description makes no item', () => { const o = { user: { login: 'outsider', id: 99 } }; const r = run({ repos: { a: [thread(1, [say(M(1), o)]), opened(2, render(M(2)), o)] } }); good(r, []); assert.equal(r.out.unverified.length, 2); });

test('nothing is too old: a request on a thread quiet for years is read, and a day count changes nothing', () => { const old = { created_at: ago(20000), updated_at: ago(20000) }; const w = { repos: { a: [thread(1, [say(M(1), old)], { updated_at: ago(20000) }), opened(2, render(M(2)), { created_at: ago(20000), updated_at: ago(20000) })] } }; for (const args of [[ME], [ME, '0'], [ME, '14']]) good(run(w, { args }), ['EX-TST-M1', 'EX-TST-M2']); });
test('any comment on a thread missing from the list is a failed read, however old', () => { const old = { created_at: ago(20000), updated_at: ago(20000) }; failed(run({ repos: { a: [thread(1, []), thread(2, [say(M(1), old)])] }, short: [['/a/issues?', 1, 1]] })); });
test('a comment that arrives during the read on a thread not yet listed is not an error', () => { const late = { created_at: ago(-1), updated_at: ago(-1) }; good(run({ repos: { a: [thread(1, [say(M(1))]), thread(2, [say('late', late)])] }, short: [['/a/issues?', 1, 1]] }), ['EX-TST-M1']); });

// ---- an empty list, and a body that cannot be read
test('an empty issue list of a configured repository is an incomplete read, never an empty inbox', () => { const w = () => ({ repos: { a: [], b: [thread(1, [say(M(1))])] } }); for (const repos of ['a\n', 'a b', 'b a', 'example/a', 'A']) { const r = run(w(), { repos }); failed(r); assert.match(r.out.read_error, /issues incomplete: example\/a/); } good(run(w(), { repos: 'b' }), ['EX-TST-M1']); good(run(w()), ['EX-TST-M1']); failed(run({ repos: { a: [thread(1, [say(M(1))])] }, short: [['/a/issues?', 1, 0]] }, { repos: 'a' })); });
const LONE = 'a \ud800 b';
test('one body that cannot be decoded is unverified alone: the rest of the inbox is read', () => {
  for (const bad of [LONE, `${LONE}\n\n${render(M(9))}`, '\udfff', 'x\ud83d']) for (const user of [{ login: 'outsider', id: 99 }, { login: 'example-boss[bot]', id: 22 }]) for (const w of [{ repos: { a: [thread(1, [say(bad, { user }), say(M(1))])] } }, { repos: { a: [opened(2, bad, { user }), thread(1, [say(M(1))])] } }, { repos: { a: [thread(1, [...chat(120), say(bad, { user }), say(M(1))])] } }]) { const r = run(w); good(r, ['EX-TST-M1']); assert.deepEqual(r.out.unverified.map((u) => [u.author, u.reason]), [[user.login.replace(/[^\w.[\]-]/g, ''), 'body cannot be read']]); }
  good(run({ repos: { a: [thread(1, [say('smile 😀'), say(M(1))])] } }), ['EX-TST-M1']); const r = run({ repos: { a: [thread(1, [say(LONE, { user: { login: 'outsider', id: 99 } }), say(M(1))])] } }, { ABOS_INBOX_UNTRUSTED: '' }); assert.equal(r.out.unverified, 1); assert.doesNotMatch(r.text, /outsider/);
  good(run({ repos: { a: [thread(1, [say(M(1))], { title: LONE })] } }), ['EX-TST-M1']); const led = (p, extra) => run({ repos: { a: [thread(1, [say(LONE)])] } }, extra).out.unverified.length; assert.equal(led(0, { ABOS_LEAD: BOSS }), 0); assert.equal(led(0, { ABOS_LEAD: ME }), 1);
});
test('a body that is missing or not text is still a failed read', () => { for (const body of [5, {}, [], undefined]) failed(run({ repos: { a: [thread(1, [{ ...say('x'), body }, say(M(1))])] } })); failed(run({ ...W(), raw: { '/b/issues/comments': '[{"body":"\\ud800"' } })); failed(run({ ...W(), raw: { '/b/issues/comments': '[{"body":"\\ud800"}]' } })); });
// A directory of an ordinary shape: notes on two entries, a retired one, one person's account under two, a wake list on every entry.
const INSTALLED = () => { const t = (login, user_id, verified_at) => [{ provider: 'github', login, user_id, verified_at }]; const LEAD = 'agent:example-lead';
  const d = { schema_version: '0.1', principals: [{ id: 'human:founder', display_name: 'Example', role: 'Founder', vendor: 'human', transports: t('example-person', 44, '2025-11-01T00:00:00Z'), wake: { mode: 'HUMAN_ASSISTED' }, status: 'ACTIVE' }, { id: LEAD, display_name: 'Lead', role: 'Engineering lead', vendor: 'anthropic', transports: t('example-boss[bot]', 22, '2025-11-01T00:00:00Z'), wake: { mode: 'SESSION' }, status: 'ACTIVE' }, { id: 'agent:example-candidate', role: 'Candidate', vendor: 'anthropic', transports: t('example-old', 55, '2025-11-01T00:00:00Z'), wake: { mode: 'SESSION' }, status: 'RETIRED' }, { id: 'agent:example-architect', display_name: 'Architect', role: 'Architect', vendor: 'openai', transports: t('example-person', 44, '2025-11-01T00:00:00Z'), wake: { mode: 'HUMAN_ASSISTED', cadence: 'on request' }, note: 'Posts through a person.', status: 'DEGRADED' }, { id: 'agent:example-assurance', display_name: 'Assurance', role: 'Assurance', vendor: 'anthropic', transports: t('example-checker', 66, '2025-11-01T00:00:00Z'), wake: { mode: 'SCHEDULED', cadence: 'hourly', evidence: 'https://example.invalid/1', observed_at: '2025-11-01T00:00:00Z' }, note: 'Account verified by the operator.', status: 'ACTIVE' }, { id: ME, display_name: 'Engineer', role: 'Engineer', vendor: 'openai', transports: t('example-me[bot]', 11, '2025-11-01T00:00:00Z'), wake: { mode: 'SCHEDULED' }, status: 'ACTIVE' }] }; d.principals = d.principals.map((p) => ({ ...p, wake: { ...p.wake, from: p.id === ME ? [LEAD] : [] } })); return { d, LEAD }; };
test('a directory with notes, a retired entry and a shared account works: the engineer gets the lead\'s requests', () => {
  const { d, LEAD } = INSTALLED(); const dir = tempDir('installed-'); const go = (x, args = [ME]) => { writeFileSync(join(dir, 'd.json'), JSON.stringify(x)); return run({ repos: { a: [thread(1, [say({ ...M(1), from: LEAD })])] } }, { args, ABOS_DIRECTORY: join(dir, 'd.json') }); };
  good(go(d), ['EX-TST-M1']); for (const p of [LEAD, 'agent:example-assurance']) good(go(d, [p]), []); for (const p of ['agent:example-architect', 'human:founder']) { const r = go(d, [p]); assert.deepEqual([r.status, r.out.fresh_source, r.out.items], [3, false, []]); assert.match(r.out.reason, /another entry holds its account/); } failed(go({ ...d, principals: d.principals.map((p) => (p.id === LEAD ? { ...p, github_app: 'x' } : p)) }));
});

test('an expected repository set: the listing that is walked must equal it, checked before any issue or comment is requested', () => {
  const world = { repos: { a: [thread(1, [say(M(1))])], b: [thread(1, [say(M(2))])] } };
  good(run(world, { ABOS_EXPECT_REPOS: 'EXAMPLE/b example/a' }), ['EX-TST-M1', 'EX-TST-M2']);        // any order, any case
  good(run(world, { ABOS_EXPECT_REPOS: 'example/a\nexample/b\n' }), ['EX-TST-M1', 'EX-TST-M2']);
  for (const expect of ['example/a', 'example/a example/b example/c', 'example/c', 'other/a example/b']) {
    const r = run(world, { ABOS_EXPECT_REPOS: expect });
    assert.equal(r.status, 4, expect + r.text + r.err); assert.match(r.out.read_error, /differ from the expected set/); assert.deepEqual(r.out.records, []); assert.equal(r.out.fresh_source, undefined);
    assert.equal(/\/issues/.test(String(r.calls)), false, `no issue or comment was requested: ${expect}`);   // nothing of an unexpected installation is read
  }
  // Exit 4 only for a COMPLETE listing that differs; a listing that is short is a failed read (exit 3), so the whole wake fails loudly.
  const none = run({ repos: { a: [] }, list: [], total: 0 }, { ABOS_EXPECT_REPOS: 'example/a' }); assert.equal(none.status, 4, none.text + none.err);   // no rows, total 0: a mismatch
  for (const [what, w] of [['no rows, total 1', { repos: { a: [] }, list: [], total: 1 }], ['fewer rows than the total', { repos: { a: [], b: [] }, list: ['a'], total: 2 }]]) {
    for (const extra of [{ ABOS_EXPECT_REPOS: 'example/a' }, { ABOS_EXPECT_REPOS: 'example/a example/b' }, {}]) {
      const r = run(w, extra); assert.equal(r.status, 3, `${what} ${JSON.stringify(extra)} ${r.text}${r.err}`); assert.match(r.out.read_error, /repository list incomplete/); assert.equal(/\/issues/.test(String(r.calls)), false);
    }
  }
  assert.equal(run({ repos: { a: [] }, list: [], total: 0 }).status, 3);                                    // empty and no expectation: still the old failure
  good(run(world, { ABOS_EXPECT_REPOS: '' }), ['EX-TST-M1', 'EX-TST-M2']);                                  // unset or empty: no check, as before
});
