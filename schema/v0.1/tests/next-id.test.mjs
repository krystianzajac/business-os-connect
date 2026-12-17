// abos-post --id next: sessions that post at the same time each get their own number, and the same message is never posted twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './tmp.mjs';

const tool = new URL('../tools/abos-post', import.meta.url).pathname;
// A stand-in broker: a comment is stored under its own number, and a read gives back what was stored.
const BROKER = `#!/bin/bash
D="$(dirname "$0")"; echo "$1 $2 $3 $4" >> "$D/calls"
if [ "$2" = issue ]; then
  [ ! -e "$D/fail" ] || exit 1
  n=$$; cp "\${@: -1}" "$D/comment-$n"; echo "https://example.invalid/c/3#issuecomment-$n"
else cat "$D/comment-\${3##*/}"; fi
`;
function home({ prefix = 'EX-NEXT', sent = [] } = {}) {
  const h = tempDir('next-id-'); for (const d of ['state', 'config', 'state/outbox.pending']) mkdirSync(join(h, d));
  writeFileSync(join(h, 'broker'), BROKER); chmodSync(join(h, 'broker'), 0o755);
  if (prefix) writeFileSync(join(h, 'config', 'id-prefix'), `${prefix}\n`);
  if (sent.length) writeFileSync(join(h, 'state', 'outbox.jsonl'), sent.map((id) => `${JSON.stringify({ message_id: id })}\n`).join(''));
  return h;
}
let n = 0;
function call(h, { id = 'next', number = '3', repo = 'example-repo', text = `A plain line, number ${++n}.\n`, args = [], env = {} } = {}) {
  const file = join(h, `t${++n}.md`); writeFileSync(file, text);
  return [[tool, repo, number, '--from', 'agent:example-lead', '--id', id, '--to', 'agent:example-architect', '--type', 'STATUS', '--text', file, ...args],
    { encoding: 'utf8', env: { ...process.env, ABOS_HOME: h, ABOS_POST_OWNER: 'example-owner', ABOS_GH_BROKER: join(h, 'broker'), ABOS_ID_PREFIX: '', ...env } }];
}
const post = (h, o) => spawnSync('bash', ...call(h, o));
const later = (h, o) => new Promise((ok) => { const [argv, opts] = call(h, o); const c = spawn('bash', argv, opts); let stdout = '', stderr = ''; c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; }); c.on('close', (status) => ok({ status, stdout, stderr })); });
const ledger = (h) => readFileSync(join(h, 'state', 'outbox.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).message_id);
const pending = (h) => readdirSync(join(h, 'state', 'outbox.pending')).sort();
const posts = (h) => (existsSync(join(h, 'calls')) ? readFileSync(join(h, 'calls'), 'utf8').split('\n').filter((l) => l.startsWith('gh issue')).length : 0);
const ids = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `EX-NEXT-${from + i}`);

test('ten callers at once get ten different ids, each posted once, recorded and read back', async () => {
  const h = home({ sent: ['EX-NEXT-7'] });
  const rs = await Promise.all(Array.from({ length: 10 }, () => later(h)));
  for (const r of rs) assert.equal(r.status, 0, r.stderr);
  const got = rs.map((r) => r.stdout.match(/^(EX-NEXT-\d+) https:\/\/example\.invalid\/c\/3#issuecomment-(\d+)\n$/)); assert.ok(got.every(Boolean));
  const order = (a, b) => a.length - b.length || a.localeCompare(b);
  assert.deepEqual(got.map((m) => m[1]).sort(order), ids(8, 17)); assert.deepEqual(ledger(h).sort(order), ids(7, 17)); assert.equal(posts(h), 10);
  for (const [, id, c] of got) assert.ok(readFileSync(join(h, `comment-${c}`), 'utf8').includes(`"message_id": "${id}"`));
  assert.equal(existsSync(join(h, 'state', 'outbox.pending.lock')), false);
});
test('the next number is above every number sent or reserved; other ids do not count', () => {
  const h = home({ sent: ['EX-NEXT-4', 'EX-NEXT-99-A', 'EX-OTHER-500', 'EX-NEXT-2026-12-13'] }); writeFileSync(join(h, 'state', 'outbox.pending', 'EX-NEXT-9'), 'x\n');
  assert.match(post(h).stdout, /^EX-NEXT-10 /); assert.match(post(home()).stdout, /^EX-NEXT-1 /);
});
test('an explicit id works as before, prints only the address, and next goes on above it', () => {
  const h = home(); const r = post(h, { id: 'EX-NEXT-20' }); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /^https:\S+\n$/);
  assert.match(post(h).stdout, /^EX-NEXT-21 /);
});
test('a stale lock is refused at once, with its path, pid and age, and nothing is posted or reserved', () => {
  const h = home(); const lock = join(h, 'state', 'outbox.pending.lock'); mkdirSync(lock);
  const gone = spawnSync(process.execPath, ['-e', '']).pid; writeFileSync(join(lock, 'pid'), String(gone));
  const old = new Date(Date.now() - 90000); utimesSync(lock, old, old);
  const r = post(h); assert.equal(r.status, 2); assert.ok(r.stderr.includes(`stale lock ${lock} (pid ${gone}, age 9`), r.stderr); assert.match(r.stderr, /remove it only if that pid is not running/);
  assert.equal(posts(h), 0); assert.deepEqual(pending(h), []); assert.ok(existsSync(lock));
});
test('a lock held by a running process is waited for, then refused', () => {
  const h = home(); const lock = join(h, 'state', 'outbox.pending.lock'); mkdirSync(lock); writeFileSync(join(lock, 'pid'), String(process.pid));
  const r = post(h, { env: { ABOS_ID_WAIT_MS: '200' } }); assert.equal(r.status, 2); assert.ok(r.stderr.includes(lock), r.stderr); assert.ok(r.stderr.includes(`pid ${process.pid}`), r.stderr); assert.equal(posts(h), 0);
});
test('after a failed or uncertain post the same message is refused, not posted under a new number', () => {
  const h = home(); writeFileSync(join(h, 'fail'), ''); const text = 'Please review this.\n';
  const r = post(h, { text }); assert.equal(r.status, 1); assert.match(r.stderr, /EX-NEXT-1 failed or its result is unknown/); assert.match(r.stderr, /retry with --id EX-NEXT-1/);
  const again = post(h, { text }); assert.equal(again.status, 2); assert.match(again.stderr, /same message .*EX-NEXT-1/); assert.equal(posts(h), 1); assert.deepEqual(pending(h), ['EX-NEXT-1']);
  assert.match(post(h, { text: 'Another message.\n', args: ['--dry-run'] }).stdout, /EX-NEXT-2/);
});
test('the same message is refused after it was sent, and after it was tried under an explicit id', () => {
  const h = home(); assert.equal(post(h, { id: 'EX-OUT-1', text: 'Same.\n' }).status, 0);
  const r = post(h, { text: 'Same.\n' }); assert.equal(r.status, 2); assert.match(r.stderr, /same message .*EX-OUT-1/); assert.equal(posts(h), 1);
});
test('the same message sent ten times at once is posted once', async () => {
  const h = home(); const rs = await Promise.all(Array.from({ length: 10 }, () => later(h, { text: 'One message.\n' })));
  assert.deepEqual(rs.map((r) => r.status).sort(), [0, ...Array(9).fill(2)]); assert.equal(posts(h), 1); assert.deepEqual(pending(h), ['EX-NEXT-1']);
});
test('a message that is refused uses no number, and neither does a dry run', () => {
  const h = home(); const bad = post(h, { args: ['--expect', 'answer'] }); assert.equal(bad.status, 2); assert.match(bad.stderr, /refusing/); assert.deepEqual(pending(h), []);
  const dry = post(h, { args: ['--dry-run'] }); assert.equal(dry.status, 0, dry.stderr); assert.match(dry.stdout, /"message_id": "EX-NEXT-1"/); assert.match(dry.stderr, /not reserved/); assert.deepEqual(pending(h), []);
  assert.match(post(h).stdout, /^EX-NEXT-1 /);
});
test('a number of any length that was sent or reserved counts, exactly', () => {
  for (const [last, then] of [['1234567890', '1234567891'], ['9007199254740993', '9007199254740994'], ['0041', '42']]) {
    assert.match(post(home({ sent: [`EX-NEXT-${last}`] })).stdout, new RegExp(`^EX-NEXT-${then} `), last);
    const h = home(); writeFileSync(join(h, 'state', 'outbox.pending', `EX-NEXT-${last}`), 'x\n'); assert.match(post(h).stdout, new RegExp(`^EX-NEXT-${then} `), last);
  }
});
test('when the next number would make the id too long, nothing is reserved or posted, and it says so', () => {
  const h = home({ sent: [`EX-NEXT-${'9'.repeat(24)}`] }); const r = post(h);
  assert.equal(r.status, 2); assert.match(r.stderr, /no free number left/); assert.equal(posts(h), 0); assert.deepEqual(pending(h), []);
});
test('an earlier explicit id that ends in 0 does not stop the next one', () => {
  const h = home(); assert.equal(post(h, { id: 'EX-NEXT-0' }).status, 0); const r = post(h); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /^EX-NEXT-1 /);
  const reply = post(h, { args: ['--in-reply-to', 'EX-NEXT-0,EX-NEXT-00'] }); assert.equal(reply.status, 0, reply.stderr); assert.match(reply.stdout, /^EX-NEXT-2 /);
  const again = post(h, { id: 'EX-NEXT-0' }); assert.equal(again.status, 2); assert.match(again.stderr, /already sent/);
});
test('with the longest prefix, a reply to any of its ids is allowed', () => {
  const p = 'EX-NEXT-ABCDEFGHIJKLMNOPQRSTUV';
  for (const irt of [`${p}-0`, `${p}-2`, `${p}-0,${p}-1,${p}-2`]) { const r = post(home({ prefix: p }), { args: ['--in-reply-to', irt, '--dry-run'] }); assert.equal(r.status, irt.includes('-1') ? 2 : 0, `${irt}: ${r.stderr}`); }
  const r = post(home({ prefix: p, sent: [0, 1, 2].map((i) => `${p}-${i}`) }), { args: ['--in-reply-to', `${p}-0,${p}-1,${p}-2`] }); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, new RegExp(`^${p}-3 `));
});
test('the same message is the same however its issue number, repository or list of people is written', () => {
  const h = home(); const text = 'One thread.\n'; const cc = (v) => ['--cc', v]; assert.equal(post(h, { text, args: cc('agent:example-a,agent:example-b') }).status, 0);
  for (const o of [{ number: '03' }, { number: '0003' }, { repo: 'Example-Repo' }, { args: cc('agent:example-b,agent:example-a') }]) {
    const r = post(h, { text, args: cc('agent:example-a,agent:example-b'), ...o }); assert.equal(r.status, 2, JSON.stringify(o)); assert.match(r.stderr, /same message/);
  }
  assert.equal(posts(h), 1); assert.equal(post(h, { text, args: cc('agent:example-a,agent:example-b'), number: '30' }).status, 0);
  assert.equal(post(h, { number: '0' }).status, 2);
  const z = home(); assert.equal(post(z, { number: '03' }).status, 0); assert.match(readFileSync(join(z, 'calls'), 'utf8'), /^gh issue comment 3$/m);
});
test('the comment read back must be the whole message, not a part of it that names the id', () => {
  const whole = 'cat "$D/comment-${3##*/}"';
  const bad = { 'the id alone': `echo '"message_id": "EX-NEXT-1"'`, 'no envelope': `${whole} | grep -v connect-envelope`, 'another sender': `${whole} | sed s/agent:example-lead/agent:example-other/`, 'other text': `${whole} | sed s/Please/Do/` };
  for (const [what, cmd] of Object.entries(bad)) {
    const h = home(); writeFileSync(join(h, 'broker'), BROKER.replace(whole, cmd)); const r = post(h, { text: 'Please read.\n' });
    assert.equal(r.status, 1, what); assert.match(r.stderr, /could not be read back/); assert.deepEqual(ledger(h), ['EX-NEXT-1']);
  }
  const through = (cmd, o) => { const h = home(); writeFileSync(join(h, 'broker'), BROKER.replace(whole, cmd)); return post(h, o); };
  for (const cmd of [`${whole} | awk '{ printf "%s\\r\\n", $0 }'`, `${whole}; echo; echo`]) { const r = through(cmd); assert.equal(r.status, 0, `${cmd}: ${r.stderr}`); }
  const joined = through(`${whole} | tr -d '\\r'`, { text: 'Two\rlines.\n' }); assert.equal(joined.status, 1, 'two lines are not one'); assert.match(joined.stderr, /could not be read back/);
});
test('no prefix, or one that is not plain letters, digits and hyphens, is refused', () => {
  const none = post(home({ prefix: '' })); assert.equal(none.status, 2); assert.match(none.stderr, /id-prefix/);
  for (const p of ['../x', 'a b', 'EX-']) { const h = home({ prefix: p }); const r = post(h); assert.equal(r.status, 2, p); assert.match(r.stderr, /prefix/); assert.equal(posts(h), 0); }
});
test('a comment that cannot be read back with its id is reported, recorded and not posted again', () => {
  const h = home(); writeFileSync(join(h, 'broker'), BROKER.replace('else cat', 'else true')); const text = 'Read me back.\n';
  const r = post(h, { text }); assert.equal(r.status, 1); assert.match(r.stderr, /posted as EX-NEXT-1 .*could not be read back/); assert.deepEqual(ledger(h), ['EX-NEXT-1']);
  assert.equal(post(h, { text }).status, 2); assert.equal(posts(h), 1);
});

// The destination owner is part of what makes two messages the same.
test('the same message to same-named repositories of two owners is two messages; to one owner, still one', () => {
  const h = home(); const text = 'One plain line, the same for both.\n';
  const a = post(h, { text, env: { ABOS_POST_OWNER: 'first-owner' } }); const b = post(h, { text, env: { ABOS_POST_OWNER: 'second-owner' } });
  assert.equal(a.status, 0, a.stderr); assert.equal(b.status, 0, b.stderr); assert.equal(posts(h), 2); assert.notEqual(a.stdout.split(' ')[0], b.stdout.split(' ')[0]);
  const again = post(h, { text, env: { ABOS_POST_OWNER: 'second-owner' } }); assert.notEqual(again.status, 0); assert.match(again.stderr, /already sent or attempted/); assert.equal(posts(h), 2);
  assert.deepEqual(readFileSync(join(h, 'state', 'outbox.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).owner).sort(), ['first-owner', 'second-owner']);
});
test('a reservation made before owners were part of the fingerprint still stops a retry, for any owner; new ones do not cross owners', () => {
  const h = tempDir('legacy-'); const state = join(h, 'state'); mkdirSync(join(state, 'outbox.pending'), { recursive: true });
  const env = join(h, 'e.json'); const text = join(h, 't.md'); writeFileSync(env, JSON.stringify({ from: 'agent:example-lead', to: ['agent:example-architect'], type: 'STATUS' })); writeFileSync(text, 'A line.\n');
  const run = (verb, repo, extra = {}) => spawnSync(process.execPath, [new URL('../tools/next-id.mjs', import.meta.url).pathname, verb, repo, '3', env, text], { encoding: 'utf8', env: { ...process.env, STATE: state, PREFIX: 'EX-LEG', ...extra } });
  const legacyMark = run('fingerprint', 'example-repo').stdout.trim(); const ownerMark = run('fingerprint', 'first-owner/example-repo').stdout.trim();
  assert.notEqual(legacyMark, ownerMark); assert.notEqual(ownerMark, run('fingerprint', 'second-owner/example-repo').stdout.trim());
  writeFileSync(join(state, 'outbox.pending', 'EX-LEG-1'), `2026-01-01T00:00:00Z\n${legacyMark}\n`);
  for (const verb of ['peek', 'reserve']) for (const repo of ['first-owner/example-repo', 'second-owner/example-repo']) { const r = run(verb, repo); assert.equal(r.status, 2, `${verb} ${repo}`); assert.match(r.stderr, /already sent or attempted as EX-LEG-1/); }
  assert.equal(run('reserve', 'example-repo').status, 2);   // the old call form is still exact
  rmSync(join(state, 'outbox.pending', 'EX-LEG-1')); writeFileSync(join(state, 'outbox.pending', 'EX-LEG-2'), `2026-01-01T00:00:00Z\n${ownerMark}\n`);
  assert.equal(run('reserve', 'first-owner/example-repo').status, 2); const other = run('reserve', 'second-owner/example-repo'); assert.equal(other.status, 0, other.stderr); assert.equal(other.stdout.trim(), 'EX-LEG-3');
});
