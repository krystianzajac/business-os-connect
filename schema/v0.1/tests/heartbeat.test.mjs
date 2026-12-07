import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, rmdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseInstant, isInstant } from '../lib/instant.js';
import { validateHeartbeat, validReceipt, admit, sign, acceptPost, threadLine, fromThread, lastFromLog, ingest, LINE_PREFIX, MAX_BODY, ISSUE_TEXT } from '../tools/heartbeat.mjs';
import { tempDir } from './tmp.mjs';

const file = new URL('../fixtures/heartbeats.example.jsonl', import.meta.url).pathname;
const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
const ok = () => structuredClone(JSON.parse(lines[0]));
const tool = new URL('../tools/heartbeat.mjs', import.meta.url).pathname;
const NOW = '2026-01-10T11:56:00Z';
const AGENTS = ['agent:example-lead'];
const KEYS = { 'finance-doctor-1': { secret: 'test-only-secret', agents: ['agent:example-finance-hermes'] }, 'hub-1': { secret: 'other-test-secret', agents: ['agent:example-finance-hermes'], forwarder: 'hub' } };

test('the examples are valid: ok, degraded and down', () => {
  for (const l of lines) assert.deepEqual(validateHeartbeat(JSON.parse(l)), [], l);
  assert.deepEqual(lines.map((l) => JSON.parse(l).status), ['ok', 'degraded', 'down']);
});
test('every field is required, and no other field is allowed', () => {
  for (const k of ['agent', 'team', 'kind', 'status', 'canary', 'last_ok_at', 'issue', 'sent_at', 'key_ref']) { const r = ok(); delete r[k]; assert.ok(validateHeartbeat(r).length, k); }
  const r = ok(); r.customer = 'x'; assert.ok(validateHeartbeat(r).length);
  const c = ok(); c.canary.detail = 'x'; assert.ok(validateHeartbeat(c).length);
  for (const bad of [null, [], 'x', 5]) assert.ok(validateHeartbeat(bad).length);
});
test('kinds, statuses, teams, agents and key references are checked', () => {
  const at = (k, v) => { const r = ok(); r[k] = v; return validateHeartbeat(r).length; };
  for (const v of ['hermes', 'claude-code', 'codex', 'evals', 'other']) assert.equal(at('kind', v), 0, v);
  for (const v of ['Hermes', 'openclaw', '']) assert.ok(at('kind', v), v);
  for (const v of ['up', 'OK', null]) assert.ok(at('status', v), String(v));
  for (const v of ['Finance', 'a b', '', 'x'.repeat(41)]) assert.ok(at('team', v), v);
  for (const v of ['hermes', 'agent:X', 'human:']) assert.ok(at('agent', v), v);
  for (const v of ['hmac:k1', 'github:example-doctor']) assert.equal(at('key_ref', v), 0, v);
  for (const v of ['k1', 'hmac:', 'token:abc', 'hmac:K1', 'hmac:sha256=abcdef']) assert.ok(at('key_ref', v), v);
  assert.ok(at('sent_at', 'now'));
});
test('status, canary and issue agree', () => {
  const r = ok(); r.canary.result = 'fail'; assert.match(validateHeartbeat(r).join(), /status ok needs a canary that passed/);
  const i = ok(); i.issue = 'other'; assert.match(validateHeartbeat(i).join(), /issue must be null/);
  const d = ok(); d.status = 'degraded'; assert.match(validateHeartbeat(d).join(), /issue must name a code/);
  const l = ok(); l.last_ok_at = '2026-01-10T11:00:00Z'; assert.match(validateHeartbeat(l).join(), /time of the canary that passed/);
  const n = ok(); n.status = 'degraded'; n.issue = 'canary_not_run'; n.canary = { result: 'not_run', checked_at: null }; n.last_ok_at = null; assert.deepEqual(validateHeartbeat(n), []);
  const f = ok(); f.status = 'down'; f.issue = 'no_reply'; f.canary = { result: 'fail', checked_at: null }; assert.match(validateHeartbeat(f).join(), /checked_at is needed/);
  const late = ok(); late.canary.checked_at = '2026-01-10T12:00:00Z'; late.last_ok_at = late.canary.checked_at; assert.match(validateHeartbeat(late).join(), /after sent_at/);
});
test('the issue is a code from a finite list, never text; the receiver owns the words for every code', () => {
  const at = (v) => { const r = ok(); r.status = 'degraded'; r.issue = v; return validateHeartbeat(r); };
  const schema = JSON.parse(readFileSync(new URL('../schemas/heartbeat.schema.json', import.meta.url), 'utf8')).properties.issue.enum.filter((x) => x !== null);
  assert.deepEqual(Object.keys(ISSUE_TEXT).sort(), [...schema].sort());
  for (const c of schema) { assert.deepEqual(at(c), [], c); assert.ok(ISSUE_TEXT[c].length > 5); }
  for (const s of ['model sign-in expired', 'replies take over a minute', 'Sign_in_expired', 'sign_in_expired ', '', 'customer Acme is waiting']) assert.ok(at(s).length, s);
});
test('a signed POST: accepted only with the right key, signature, agent, clock and order', () => {
  const body = JSON.stringify(ok()); const sig = sign(body, 'test-only-secret');
  const post = (o) => acceptPost({ body, keyId: 'finance-doctor-1', signature: sig, keys: KEYS, now: NOW, ...o });
  const good = post(); assert.equal(good.ok, true); assert.deepEqual(good.receipt, { received_at: '2026-01-10T11:56:00.000Z', via: 'api', heartbeat: ok() });
  assert.deepEqual([post({ keyId: 'nope' }).status, post({ signature: sign(body, 'wrong') }).status, post({ signature: undefined }).status, post({ body: `${body} ` }).status], [401, 401, 401, 401]);
  assert.equal(post({ now: '2026-01-10T12:05:00Z' }).status, 422);
  assert.equal(post({ lastSentAt: { 'agent:example-finance-hermes': ok().sent_at } }).status, 409);
  const other = { ...ok(), agent: 'agent:example-gtm-hermes' }; const ob = JSON.stringify(other);
  assert.equal(acceptPost({ body: ob, keyId: 'finance-doctor-1', signature: sign(ob, 'test-only-secret'), keys: KEYS, now: NOW }).status, 403);
  const big = 'x'.repeat(MAX_BODY + 1); assert.equal(acceptPost({ body: big, keyId: 'finance-doctor-1', signature: sign(big, 'test-only-secret'), keys: KEYS, now: NOW }).status, 413);
  assert.equal(acceptPost({ body: '', keyId: 'finance-doctor-1', signature: sign('', 'test-only-secret'), keys: KEYS, now: NOW }).status, 400);
  const nj = 'not json'; assert.equal(acceptPost({ body: nj, keyId: 'finance-doctor-1', signature: sign(nj, 'test-only-secret'), keys: KEYS, now: NOW }).status, 400);
  for (const r of [post({ signature: sign(body, 'wrong') }), post({ keyId: 'nope' })]) assert.doesNotMatch(JSON.stringify(r), /test-only-secret|example-finance/);
});
test('an opt-in forward from another instance: its own key, its own key_ref, marked as forwarded', () => {
  const rec = { ...ok(), key_ref: 'hmac:hub-1' }; const body = JSON.stringify(rec);
  const r = acceptPost({ body, keyId: 'hub-1', signature: sign(body, 'other-test-secret'), keys: KEYS, now: NOW }); assert.equal(r.ok, true); assert.equal(r.receipt.via, 'forward');
  const raw = JSON.stringify(ok()); assert.equal(acceptPost({ body: raw, keyId: 'hub-1', signature: sign(raw, 'other-test-secret'), keys: KEYS, now: NOW }).status, 403);
});
test('a thread line: only the expected account, unedited, one line, key_ref naming that App; GitHub time is the receipt time', () => {
  const author = { login: 'example-doctor[bot]', id: 42 };
  const rec = JSON.parse(lines[2]); const line = threadLine(rec); assert.ok(line.startsWith(LINE_PREFIX));
  const c = (o) => ({ id: 1, user: { login: 'example-doctor[bot]', id: 42 }, body: line, created_at: '2026-01-10T11:55:01Z', updated_at: '2026-01-10T11:55:01Z', ...o });
  const r = fromThread([c(), c({ id: 2, body: 'a person says hello' })], { author, agents: AGENTS });
  assert.deepEqual(r.receipts, [{ received_at: '2026-01-10T11:55:01.000Z', via: 'thread', comment: '1', heartbeat: rec }]); assert.deepEqual(r.errors, []); assert.deepEqual(r.lastSentAt, { 'agent:example-lead': rec.sent_at });
  const bad = fromThread([c({ id: 3, user: { login: 'example-doctor[bot]', id: 43 } }), c({ id: 4, updated_at: '2026-01-10T11:56:00Z' }), c({ id: 5, body: `${line}\nmore` }), c({ id: 6, body: `${LINE_PREFIX}{` }), c({ id: 7, body: threadLine({ ...rec, key_ref: 'github:someone-else' }) })], { author, agents: AGENTS });
  assert.deepEqual(bad.receipts, []); assert.deepEqual(bad.errors.map((e) => e.comment), [3, 4, 5, 6, 7]);
  assert.throws(() => threadLine({ ...rec, status: 'ok' }));
});
test('a thread line is bound to the agents its App is authorised for, like a POST key', () => {
  const author = { login: 'example-doctor[bot]', id: 42 }; const rec = JSON.parse(lines[2]);
  const c = { id: 1, user: author, body: threadLine(rec), created_at: '2026-01-10T11:55:01Z', updated_at: '2026-01-10T11:55:01Z' };
  for (const agents of [['agent:example-finance-hermes'], [], undefined]) { const r = fromThread([c], { author, agents }); assert.deepEqual(r.receipts, []); assert.match(r.errors[0].error, /may not speak for this agent/); }
});
test('a thread line has the same freshness and order as a POST: within 5 minutes of its posting time, newer than the last admitted', () => {
  const author = { login: 'example-doctor[bot]', id: 42 }; const rec = JSON.parse(lines[2]);
  const c = (id, at, r = rec) => ({ id, user: author, body: threadLine(r), created_at: at, updated_at: at });
  assert.match(fromThread([c(1, '2026-01-10T12:30:00Z')], { author, agents: AGENTS }).errors[0].error, /more than 5 minutes/);
  const replay = fromThread([c(2, '2026-01-10T11:56:00Z'), c(1, '2026-01-10T11:55:01Z')], { author, agents: AGENTS });
  assert.deepEqual(replay.receipts.map((x) => x.comment), ['1']); assert.match(replay.errors[0].error, /not newer/);
  assert.match(fromThread([c(1, '2026-01-10T11:55:01Z')], { author, agents: AGENTS, lastSentAt: { 'agent:example-lead': rec.sent_at } }).errors[0].error, /not newer/);
  const older = { ...rec, sent_at: '2026-01-10T11:52:00Z', canary: { result: 'fail', checked_at: '2026-01-10T11:51:00Z' } };
  assert.match(fromThread([c(1, '2026-01-10T11:55:01Z'), c(2, '2026-01-10T11:55:02Z', older)], { author, agents: AGENTS }).errors[0].error, /not newer/);
});
test('ingest: the receipts log is the one record; admission and storage happen in one locked, atomic replace', () => {
  const d = tempDir('ing-'); const log = join(d, 'heartbeats.jsonl'); const author = { login: 'example-doctor[bot]', id: 42 }; const rec = JSON.parse(lines[2]);
  const comments = [{ id: 1, user: author, body: threadLine(rec), created_at: '2026-01-10T11:55:01Z', updated_at: '2026-01-10T11:55:01Z' }];
  const run = () => ingest(log, (state) => fromThread(comments, { author, agents: AGENTS, ...state }));
  assert.equal(run().receipts.length, 1); const after = readFileSync(log, 'utf8');
  assert.deepEqual(run(), { receipts: [], errors: [], lastSentAt: { 'agent:example-lead': rec.sent_at } }); assert.equal(readFileSync(log, 'utf8'), after);
  assert.deepEqual(lastFromLog(after).lastSentAt, { 'agent:example-lead': rec.sent_at }); assert.deepEqual([...lastFromLog(after).seen], ['1']);
  const post = JSON.stringify({ ...ok(), sent_at: '2026-01-10T11:55:04Z' });
  const p = ingest(log, ({ lastSentAt }) => { const x = acceptPost({ body: post, keyId: 'finance-doctor-1', signature: sign(post, 'test-only-secret'), keys: KEYS, now: NOW, lastSentAt }); return { receipts: x.ok ? [x.receipt] : [], errors: x.ok ? [] : [x] }; });
  assert.equal(p.receipts.length, 1);
  const again = ingest(log, ({ lastSentAt }) => { const x = acceptPost({ body: post, keyId: 'finance-doctor-1', signature: sign(post, 'test-only-secret'), keys: KEYS, now: NOW, lastSentAt }); return { receipts: x.ok ? [x.receipt] : [], errors: x.ok ? [] : [x] }; });
  assert.equal(again.errors[0].status, 409);
  mkdirSync(`${log}.lock`); assert.throws(() => run(), /another process/); rmdirSync(`${log}.lock`);
  assert.throws(() => ingest(log, () => { throw new Error('boom'); }), /boom/); assert.equal(existsSync(`${log}.lock`), false);
});
test('ingest: a new log is empty, but a damaged one is refused whole and left as it was', () => {
  const d = tempDir('dmg-'); const author = { login: 'example-doctor[bot]', id: 42 }; const rec = JSON.parse(lines[2]);
  const comments = [{ id: 1, user: author, body: threadLine(rec), created_at: '2026-01-10T11:55:01Z', updated_at: '2026-01-10T11:55:01Z' }];
  const run = (log) => ingest(log, (state) => fromThread(comments, { author, agents: AGENTS, ...state }));
  assert.equal(run(join(d, 'new.jsonl')).receipts.length, 1);
  const empty = join(d, 'empty.jsonl'); writeFileSync(empty, '\n\n'); assert.equal(run(empty).receipts.length, 1);
  const good = JSON.stringify({ received_at: '2026-01-10T11:54:31Z', via: 'api', heartbeat: rec });
  for (const bad of ['not json', '{}', JSON.stringify({ received_at: 'x', via: 'api', heartbeat: rec }), JSON.stringify({ received_at: '2026-01-10T11:50:01Z', via: 'api', heartbeat: { agent: 'agent:example-lead' } }), JSON.stringify({ received_at: '2026-01-10T11:50:01Z', via: 'thread', heartbeat: rec }), 'null',
    JSON.stringify({ received_at: '2026-01-10T11:50:01Z', via: 'api', heartbeat: { ...rec, sent_at: 1768045800000 } }),
    JSON.stringify({ received_at: 1768045801000, via: 'api', heartbeat: rec }),
    JSON.stringify({ received_at: '2026-01-10T11:50:01Z', via: 'carrier-pigeon', heartbeat: rec }),
    JSON.stringify({ received_at: '2026-01-10T11:50:01Z', via: 'api', heartbeat: rec, extra: 1 }),
    JSON.stringify({ received_at: '2026-01-10T11:50:01Z', via: 'thread', comment: 'x1', heartbeat: rec }),
    JSON.stringify({ received_at: '2026-01-10T11:50:01Z', via: 'api', heartbeat: { ...rec, status: 'ok' } }),
    JSON.stringify({ received_at: '2026-01-10T11:50:01Z', via: 'api', heartbeat: { ...rec, team: 7 } }),
    JSON.stringify({ received_at: '2026-01-10T11:54:31Z', via: ['thread'], comment: '12', heartbeat: rec }),
    JSON.stringify({ received_at: '2026-01-10T11:54:31Z', via: ['api'], heartbeat: rec }),
    JSON.stringify({ received_at: '2026-01-10', via: 'api', heartbeat: rec }),
    JSON.stringify({ received_at: '2026-01-10 11:54:31Z', via: 'api', heartbeat: rec }),
    JSON.stringify({ received_at: '2026-01-10T11:54:31Z', via: 'thread', comment: 12, heartbeat: rec }),
    JSON.stringify({ received_at: '2026-01-10T11:54:31Z', via: 'thread', comment: '', heartbeat: rec }),
    JSON.stringify({ received_at: '2026-01-10T11:54:31Z', via: 'api', heartbeat: { ...rec, sent_at: '2026-01-10' } })]) {
    const log = join(d, 'bad.jsonl'); const text = `${good}\n${bad}\n`; writeFileSync(log, text);
    const bytes = readFileSync(log); assert.throws(() => run(log), /damaged at line 2/, bad); assert.ok(readFileSync(log).equals(bytes), bad); assert.equal(readFileSync(log, 'utf8'), text, bad); assert.equal(existsSync(`${log}.lock`), false);
  }
  assert.throws(() => lastFromLog('not json'), /damaged at line 1/);
  const dir = join(d, 'adir'); mkdirSync(dir); assert.throws(() => run(dir));
});
test('admit refuses when the ordering history it is given cannot be read', () => {
  const r = ok(); const at = { receivedAt: r.sent_at, agents: [r.agent] };
  for (const bad of [12345, null, {}, 'yesterday', ['2026-01-10T11:00:00Z']]) assert.deepEqual(admit(r, { ...at, lastSentAt: { [r.agent]: bad } }), { status: 500, reason: 'the ordering history cannot be read' }, JSON.stringify(bad));
  assert.equal(admit(r, { ...at, lastSentAt: null }).status, 500);
  assert.equal(admit(r, { ...at, lastSentAt: { 'agent:other-x': 'x', [r.agent]: '2026-01-10T11:00:00Z' } }), null);
});
test('the shared contradictory fixture: every record is refused (Mission Control tests the same file never shows green)', () => {
  const cases = readFileSync(new URL('../fixtures/heartbeats.invalid.jsonl', import.meta.url), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(cases.length >= 10);
  for (const c of cases) assert.ok(validateHeartbeat(c.heartbeat).length, c.why);
});
test('the one strict time: every case of the shared table (Mission Control runs the same table on the same file)', () => {
  const table = JSON.parse(readFileSync(new URL('../lib/instant.table.json', import.meta.url), 'utf8'));
  assert.ok(table.cases.length >= 20);
  for (const c of table.cases) { const got = parseInstant(c.value); if (c.ms === null) assert.ok(Number.isNaN(got), JSON.stringify(c.value)); else assert.equal(got, c.ms, JSON.stringify(c.value)); assert.equal(isInstant(c.value), c.ms !== null); }
  // Every heartbeat time is held to it, and so are receipt and posting times.
  for (const c of table.cases.filter((x) => x.ms === null && typeof x.value === 'string')) {
    assert.ok(validateHeartbeat({ ...ok(), sent_at: c.value }).length, c.value);
    assert.equal(validReceipt({ received_at: c.value, via: 'api', heartbeat: ok() }), false, c.value);
    assert.equal(acceptPost({ body: JSON.stringify(ok()), keyId: 'finance-doctor-1', signature: sign(JSON.stringify(ok()), 'test-only-secret'), keys: KEYS, now: c.value }).status, 500, c.value);
    assert.match(fromThread([{ id: 1, user: { login: 'example-doctor[bot]', id: 42 }, body: threadLine(JSON.parse(lines[2])), created_at: c.value, updated_at: c.value }], { author: { login: 'example-doctor[bot]', id: 42 }, agents: AGENTS }).errors[0].error, /posting time/, c.value);
  }
});
test('a thread comment without a readable id is refused, never stored; the next good comment is admitted', () => {
  const d = tempDir('cid-'); const log = join(d, 'heartbeats.jsonl'); const author = { login: 'example-doctor[bot]', id: 42 }; const rec = JSON.parse(lines[2]);
  const c = (o) => ({ user: author, body: threadLine(rec), created_at: '2026-01-10T11:55:01Z', updated_at: '2026-01-10T11:55:01Z', ...o });
  const run = (comments) => ingest(log, (state) => fromThread(comments, { author, agents: AGENTS, ...state }));
  for (const id of [undefined, null, 0, -1, 1.5, '', '12a', '012', 'undefined', [7], { id: 7 }]) {
    const r = run([c(id === undefined ? {} : { id })]); assert.deepEqual(r.receipts, [], JSON.stringify(id)); assert.match(r.errors[0].error, /no readable comment id/); assert.equal(existsSync(log), false, JSON.stringify(id));
  }
  writeFileSync(log, ''); const before = readFileSync(log);
  assert.equal(run([c({})]).receipts.length, 0); assert.ok(readFileSync(log).equals(before));
  const ok2 = run([c({ id: 77 })]); assert.equal(ok2.receipts.length, 1); assert.equal(JSON.parse(readFileSync(log, 'utf8')).comment, '77');
  assert.deepEqual(lastFromLog(readFileSync(log, 'utf8')).lastSentAt, { 'agent:example-lead': rec.sent_at });
});
test('the one write invariant: ingest stores nothing the reader used on load would refuse, whatever produced it', () => {
  const d = tempDir('inv-'); const log = join(d, 'heartbeats.jsonl'); const rec = JSON.parse(lines[2]);
  const good = { received_at: '2026-01-10T11:54:31Z', via: 'api', heartbeat: rec };
  writeFileSync(log, `${JSON.stringify(good)}\n`); const before = readFileSync(log);
  const forged = [{ ...good, via: 'thread', comment: 'undefined' }, { ...good, received_at: '2026-01-10' }, { ...good, heartbeat: { ...rec, status: 'ok' } }, { ...good, extra: 1 }, { ...good, via: ['api'] }];
  for (const f of forged) { assert.throws(() => ingest(log, () => ({ receipts: [f], errors: [] })), /refused to write/, JSON.stringify(f)); assert.ok(readFileSync(log).equals(before)); assert.equal(existsSync(`${log}.lock`), false); }
  assert.throws(() => ingest(log, () => ({ receipts: [{ ...good, heartbeat: { ...rec, sent_at: '2026-01-10T11:54:40Z' } }, forged[0]], errors: [] })), /refused to write/); assert.ok(readFileSync(log).equals(before));
  const ok3 = ingest(log, () => ({ receipts: [{ ...good, received_at: '2026-01-10T11:55:00Z', heartbeat: { ...rec, sent_at: '2026-01-10T11:54:59Z' } }], errors: [] })); assert.equal(ok3.receipts.length, 1);
});
test('every writer path goes through ingest, and ingest reads its new text back before the write', () => {
  const src = readFileSync(new URL('../tools/heartbeat.mjs', import.meta.url), 'utf8');
  const start = src.indexOf('export function ingest('); const end = src.indexOf('\n}\n', start); assert.ok(start > 0 && end > start);
  const body = src.slice(start, end);
  const writes = [...src.matchAll(/\b(writeFileSync|renameSync|appendFileSync|createWriteStream|writeSync|copyFileSync|promises)\b/g)].filter((m) => !/^import /m.test(src.slice(src.lastIndexOf('\n', m.index) + 1, m.index + 1)));
  assert.ok(writes.length >= 2); for (const m of writes) assert.ok(m.index > start && m.index < end, `${m[1]} outside ingest`);
  assert.ok(body.indexOf('lastFromLog(next)') > 0 && body.indexOf('lastFromLog(next)') < body.indexOf('writeFileSync'), 'the reader runs before the write');
});
test('command line: check, sign and from-thread', () => {
  assert.equal(spawnSync(process.execPath, [tool, 'check', file]).status, 0);
  const d = tempDir('hb-'); const bad = join(d, 'h.jsonl'); writeFileSync(bad, `${lines[0]}\n{"agent":"agent:x-y"}\n`);
  const r = spawnSync(process.execPath, [tool, 'check', bad], { encoding: 'utf8' }); assert.equal(r.status, 1); assert.match(r.stdout, /"line": 2/);
  const key = join(d, 'k'); writeFileSync(key, 'test-only-secret\n');
  assert.equal(spawnSync(process.execPath, [tool, 'sign', key], { input: lines[0], encoding: 'utf8' }).stdout.trim(), sign(lines[0], 'test-only-secret'));
  const comments = join(d, 'c.json'); writeFileSync(comments, JSON.stringify([{ id: 9, user: { login: 'example-doctor[bot]', id: 42 }, body: threadLine(JSON.parse(lines[2])), created_at: '2026-01-10T11:55:01Z', updated_at: '2026-01-10T11:55:01Z' }]));
  const log = join(d, 'r.jsonl'); const ft = (agents) => spawnSync(process.execPath, [tool, 'from-thread', comments, '--author', 'example-doctor[bot]:42', '--agents', agents, '--log', log], { encoding: 'utf8' });
  const t = ft('agent:example-lead'); assert.equal(t.status, 0); assert.deepEqual(JSON.parse(t.stdout), { admitted: 1 }); assert.equal(JSON.parse(readFileSync(log, 'utf8')).via, 'thread');
  assert.deepEqual([ft('agent:example-lead').status, JSON.parse(ft('agent:example-lead').stdout).admitted], [0, 0]);
  const o = ft('agent:example-gtm-hermes'); assert.equal(o.status, 0, 'already admitted: skipped before the agent check');
  assert.equal(spawnSync(process.execPath, [tool, 'from-thread', comments, '--author', 'example-doctor[bot]:42']).status, 2);
  assert.equal(spawnSync(process.execPath, [tool]).status, 2);
});
