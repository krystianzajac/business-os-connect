import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inbox } from '../tools/inbox.mjs';
import { render } from '../tools/envelope.mjs';
import { check, toAlpha } from '../tools/directory.mjs';

// wake.threads: a sender listed there may start the principal only from its threads, and nobody else may start it from those threads.
const ME = 'agent:example-me'; const BOSS = 'agent:example-boss'; const GUEST = 'agent:example-guest'; const NOW = '2026-01-10T12:00:00Z';
const T = 'other-owner/example-repo#1';
const who = (id, login, user_id, wake) => ({ id, role: 'Example', vendor: 'other', transports: [{ provider: 'github', login, user_id, verified_at: '2026-01-01T00:00:00Z' }], wake: { mode: 'SESSION', ...wake }, status: 'ACTIVE' });
const source = (threads) => ({ schema_version: '0.1', principals: [who(ME, 'example-me[bot]', 11, { from: [BOSS, GUEST], ...(threads ? { threads } : {}) }), who(BOSS, 'example-boss[bot]', 22, { from: [] }), who(GUEST, 'example-guest[bot]', 33, { from: [] })] });
const dirOf = (threads) => { const s = source(threads); assert.deepEqual(check(s).errors, []); return toAlpha(s); };
const env = (from, id) => ({ schema_version: '0.1', profile: 'info-v0', message_id: id, from, to: [ME], type: 'QUESTION', created_at: '2026-01-10T09:00:00Z', authority: { claim: 'information_only' }, expected_response: { kind: 'answer' }, due: '2026-01-11T09:00:00Z' });
let n = 0; const LOGIN = { [BOSS]: ['example-boss[bot]', 22], [GUEST]: ['example-guest[bot]', 33] };
const rec = (from, id, thread, as = LOGIN[from]) => ({ id: ++n, thread, html_url: `https://example.invalid/${n}`, user: { login: as[0], id: as[1] }, created_at: '2026-01-10T09:00:00Z', updated_at: '2026-01-10T09:00:00Z', body: render(env(from, id)) });
const run = (directory, ...records) => inbox({ observed_at: '2026-01-10T11:50:00Z', records }, { principal: ME, directory, now: NOW });
const ids = (r) => r.items.map((i) => i.message_id);

test('without a binding every listed sender starts from anywhere (unchanged)', () => {
  const d = dirOf(); const r = run(d, rec(BOSS, 'EX-TST-1', T), rec(GUEST, 'EX-TST-2', 'x/y#9'), rec(BOSS, 'EX-TST-3'));
  assert.deepEqual(ids(r).sort(), ['EX-TST-1', 'EX-TST-2', 'EX-TST-3']);
});
test('a bound sender starts the principal from its thread, and the item names the thread', () => {
  const r = run(dirOf({ [GUEST]: [T] }), rec(GUEST, 'EX-TST-1', T)); assert.deepEqual(ids(r), ['EX-TST-1']); assert.equal(r.items[0].thread, T);
});
test('a bound sender on any other thread, or with no thread, starts nothing', () => {
  const d = dirOf({ [GUEST]: [T] }); for (const th of ['other-owner/example-repo#2', 'first-owner/example-repo#1', 'other-owner/other-repo#1', undefined]) {
    const r = run(d, rec(GUEST, 'EX-TST-1', th)); assert.deepEqual(ids(r), [], String(th)); assert.equal(r.no_wake.length, 1); }
});
test('another listed sender on a bound thread starts nothing, and keeps its own threads', () => {
  const d = dirOf({ [GUEST]: [T] }); assert.deepEqual(ids(run(d, rec(BOSS, 'EX-TST-1', T))), []); assert.deepEqual(ids(run(d, rec(BOSS, 'EX-TST-2', 'x/y#2'))), ['EX-TST-2']);
});
test('the bound sender name posted by another account is not verified, on its own thread too', () => {
  const r = run(dirOf({ [GUEST]: [T] }), rec(GUEST, 'EX-TST-1', T, LOGIN[BOSS]), rec(GUEST, 'EX-TST-2', T, ['example-guest[bot]', 1])); assert.deepEqual(ids(r), []);
});
test('a malformed binding fails closed: nobody is started from anywhere', () => {
  for (const bad of ['x', ['a'], null]) { const d = toAlpha(source()); d.wake_threads = { [ME]: bad }; assert.deepEqual(ids(run(d, rec(GUEST, 'EX-TST-1', T))), [], JSON.stringify(bad)); }
  const d = toAlpha(source()); d.wake_threads = { [ME]: { [GUEST]: 'not-a-list' } }; assert.deepEqual(ids(run(d, rec(GUEST, 'EX-TST-1', T))), []);
});
test('the schema accepts only owner/repo#number lists', () => {
  assert.deepEqual(check(source({ [GUEST]: [T] })).errors, []);
  for (const bad of [{ [GUEST]: [] }, { [GUEST]: ['other-owner/example-repo'] }, { [GUEST]: ['other-owner/example-repo#0'] }, { [GUEST]: ['../x#1'] }, { 'bad id': [T] }, { [GUEST]: T }]) assert.ok(check(source(bad)).errors.length > 0, JSON.stringify(bad));
});
test('a thread is one thread whatever the case of its owner and repository, on either side', () => {
  for (const [listed, seen] of [['Other-Owner/Example-Repo#1', 'other-owner/example-repo#1'], ['other-owner/example-repo#1', 'OTHER-OWNER/Example-Repo#1']]) {
    const d = dirOf({ [GUEST]: [listed] });
    assert.deepEqual(ids(run(d, rec(GUEST, 'EX-TST-1', seen))), ['EX-TST-1'], `${listed} / ${seen}`);          // the assigned sender is not lost
    assert.deepEqual(ids(run(d, rec(BOSS, 'EX-TST-2', seen))), [], `${listed} / ${seen}`);                      // and nobody else gets in by another spelling
    assert.deepEqual(ids(run(d, rec(GUEST, 'EX-TST-3', 'Other-Owner/Example-Repo#2'))), []);
  }
});
test('the same thread for two senders is rejected, in any case; a sender must be in wake.from', () => {
  const two = (a, b) => { const s = source({ [GUEST]: [a], [BOSS]: [b] }); return check(s).errors; };
  assert.ok(two(T, T).some((e) => /to both/.test(e)));
  assert.ok(two(T, T.toUpperCase().replace('#1', '#1')).some((e) => /to both/.test(e)));
  assert.deepEqual(two(T, 'other-owner/example-repo#2'), []);
  const s = source({ [GUEST]: [T] }); s.principals[0].wake.from = [BOSS]; assert.ok(check(s).errors.some((e) => /not in its wake.from/.test(e)));
});
