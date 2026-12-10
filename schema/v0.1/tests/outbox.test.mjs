import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './tmp.mjs';
import { extract, validate } from '../tools/envelope.mjs';

const tool = new URL('../tools/abos-post', import.meta.url).pathname;
const R = 'agent:example-architect';
// Due dates are relative to the real clock: the tool stamps created_at with now and refuses a due that is not after it.
const at = (hours) => new Date(Date.now() + hours * 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z');
function post(args, home) {
  const h = home || tempDir('outbox-');
  const text = join(h, 't.md'); writeFileSync(text, 'A plain summary line.\n');
  const r = spawnSync('bash', [tool, 'example-repo', '3', '--from', 'agent:example-lead', ...args.map((a) => (a === 'TEXT' ? text : a)), '--dry-run'], { encoding: 'utf8', env: { ...process.env, ABOS_HOME: h, ABOS_POST_OWNER: 'example-owner' } });
  return { ...r, home: h };
}
test('valid message renders a block that extracts and validates', () => {
  const r = post(['--id', 'EX-OUT-1', '--to', R, '--type', 'QUESTION', '--expect', 'answer', '--due', at(24), '--text', 'TEXT']);
  assert.equal(r.status, 0, r.stderr);
  const { envelope } = extract(r.stdout); assert.ok(envelope); assert.equal(validate(envelope).valid, true);
  assert.match(r.stdout, /^A plain summary line\./);
});
for (const [name, args, why] of [
  ['answer expected without due', ['--id', 'EX-OUT-2', '--to', R, '--type', 'QUESTION', '--expect', 'answer', '--text', 'TEXT'], /refusing/],
  ['due date in the past', ['--id', 'EX-OUT-7', '--to', R, '--type', 'QUESTION', '--expect', 'answer', '--due', at(-1), '--text', 'TEXT'], /due must be after created_at/],
  ['role string recipient', ['--id', 'EX-OUT-3', '--to', 'founder', '--type', 'STATUS', '--text', 'TEXT'], /refusing/],
  ['ACK requesting a reply', ['--id', 'EX-OUT-4', '--to', R, '--type', 'ACK', '--in-reply-to', 'EX-OUT-1', '--expect', 'ack', '--due', at(24), '--text', 'TEXT'], /refusing(?![\s\S]*due must be after)/],
]) test(`refuses: ${name}`, () => { const r = post(args); assert.notEqual(r.status, 0); assert.match(r.stderr, why); assert.equal(r.stdout, ''); });
test('refuses text containing an em dash', () => {
  const h = tempDir('outbox-'); const t = join(h, 'd.md'); writeFileSync(t, 'bad \u2014 dash\n');
  const r = spawnSync('bash', [tool, 'example-repo', '3', '--from', 'agent:example-lead', '--id', 'EX-OUT-5', '--to', R, '--type', 'STATUS', '--text', t, '--dry-run'], { encoding: 'utf8', env: { ...process.env, ABOS_HOME: h, ABOS_POST_OWNER: 'example-owner' } });
  assert.notEqual(r.status, 0); assert.match(r.stderr, /dash/);
});
test('refuses to run without --from: there is no default sender', () => {
  const h = tempDir('outbox-'); const t = join(h, 't.md'); writeFileSync(t, 'A plain line.\n');
  const r = spawnSync('bash', [tool, 'example-repo', '3', '--id', 'EX-OUT-11', '--to', R, '--type', 'STATUS', '--text', t, '--dry-run'], { encoding: 'utf8', env: { ...process.env, ABOS_HOME: h, ABOS_POST_OWNER: 'example-owner' } });
  assert.equal(r.status, 2); assert.match(r.stderr, /--from PRINCIPAL is required/); assert.equal(r.stdout, '');
});
test('refuses re-sending a message ID already in the outbox (retry safety)', () => {
  const h = tempDir('outbox-'); mkdirSync(join(h, 'state'));
  writeFileSync(join(h, 'state', 'outbox.jsonl'), JSON.stringify({ message_id: 'EX-OUT-6' }) + '\n');
  const r = post(['--id', 'EX-OUT-6', '--to', R, '--type', 'STATUS', '--text', 'TEXT'], h);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /already sent/);
});

test('repeated --cc and --in-reply-to accumulate instead of overwriting', () => {
  const r = post(['--id', 'EX-OUT-9', '--to', R, '--type', 'STATUS', '--in-reply-to', 'EX-ENG-201', '--in-reply-to', 'EX-ENG-202', '--cc', 'agent:example-reviewer', '--cc', 'human:example-owner', '--text', 'TEXT']);
  assert.equal(r.status, 0, r.stderr);
  const { envelope } = extract(r.stdout);
  assert.deepEqual(envelope.in_reply_to, ['EX-ENG-201', 'EX-ENG-202']);
  assert.deepEqual(envelope.cc, ['agent:example-reviewer', 'human:example-owner']);
});

test('refuses to run without a configured owner (no hard-coded default)', () => {
  const h = tempDir('outbox-');
  const t = join(h, 't.md'); writeFileSync(t, 'A plain summary line.\n');
  const env = { ...process.env, ABOS_HOME: h }; delete env.ABOS_POST_OWNER;
  const r = spawnSync('bash', [tool, 'example-repo', '3', '--from', 'agent:example-lead', '--id', 'EX-OUT-10', '--to', R, '--type', 'STATUS', '--text', t, '--dry-run'], { encoding: 'utf8', env });
  assert.notEqual(r.status, 0); assert.match(r.stderr, /owner/);
});

// ---- posting (no --dry-run) through a stand-in broker that records each call: never twice, never unchecked text
function live(home, { args = [], brokerBody = 'echo "https://example.invalid/c/1"', textFile, extraEnv = {} } = {}) {
  const h = home || tempDir('outbox-live-');
  const broker = join(h, 'broker'); writeFileSync(broker, `#!/bin/bash\necho "$*" >> ${JSON.stringify(join(h, 'calls'))}\n${brokerBody}\n`); chmodSync(broker, 0o755);
  const text = textFile || join(h, 't.md'); if (!textFile) writeFileSync(text, 'A plain summary line.\n');
  const argv = [tool, 'example-repo', '3', '--from', 'agent:example-lead', '--id', 'EX-OUT-20', '--to', R, '--type', 'STATUS', '--text', text, ...args];
  return { argv, h, opts: { encoding: 'utf8', env: { ...process.env, ABOS_HOME: h, ABOS_POST_OWNER: 'example-owner', ABOS_GH_BROKER: broker, ...extraEnv } } };
}
const run = (x) => { const r = spawnSync('bash', x.argv, x.opts); return { ...r, calls: existsSync(join(x.h, 'calls')) ? readFileSync(join(x.h, 'calls'), 'utf8').trim().split('\n') : [] }; };

test('posts once and records the message in the outbox', () => {
  const x = live(); const r = run(x);
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, 'https://example.invalid/c/1\n'); assert.equal(r.calls.length, 1);
  assert.match(r.calls[0], /^gh issue comment 3 --repo example-owner\/example-repo --body-file /);
  assert.equal(JSON.parse(readFileSync(join(x.h, 'state', 'outbox.jsonl'), 'utf8')).message_id, 'EX-OUT-20');
  const again = run(x); assert.equal(again.status, 2); assert.match(again.stderr, /already sent/); assert.equal(again.calls.length, 1);
});
test('B1: an outbox with a damaged line refuses to post (fail closed)', () => {
  const x = live(); mkdirSync(join(x.h, 'state'));
  writeFileSync(join(x.h, 'state', 'outbox.jsonl'), `${JSON.stringify({ message_id: 'EX-OUT-20' })}\nnot json\n`);
  const r = run(x); assert.equal(r.status, 2); assert.match(r.stderr, /cannot be read whole/); assert.deepEqual(r.calls, []);
});
test('B2: two senders of one id at once post it once', async () => {
  const x = live(undefined, { brokerBody: 'sleep 1; echo "https://example.invalid/c/1"' });
  const one = () => new Promise((ok) => { const c = spawn('bash', x.argv, { env: x.opts.env }); c.on('exit', (code) => ok(code)); });
  const codes = await Promise.all([one(), one()]);
  assert.deepEqual(codes.sort(), [0, 2]); assert.equal(readFileSync(join(x.h, 'calls'), 'utf8').trim().split('\n').length, 1);
});
test('B2/B3: a failed or uncertain post is tried once, with no second command, and a retry is refused', () => {
  const x = live(undefined, { brokerBody: 'exit 1' });
  const r = run(x); assert.equal(r.status, 1); assert.equal(r.calls.length, 1); assert.match(r.calls[0], /^gh issue comment /); assert.match(r.stderr, /stays reserved/);
  const again = run(x); assert.equal(again.status, 2); assert.match(again.stderr, /already attempted/); assert.equal(again.calls.length, 1);
  // Both messages name the exact pending file and say to check the thread for the id before deleting it.
  const file = join(x.h, 'state', 'outbox.pending', 'EX-OUT-20');
  for (const m of [r.stderr, again.stderr]) { assert.ok(m.includes(`pending file ${file}`), m); assert.ok(m.includes(`check the thread for message_id EX-OUT-20; only if it is not there, delete ${file} and retry`), m); }
});
test('B4: text that is a symbolic link is refused', () => {
  const h = tempDir('outbox-live-'); writeFileSync(join(h, 'real.md'), 'A plain line.\n'); symlinkSync(join(h, 'real.md'), join(h, 'link.md'));
  const r = run(live(h, { textFile: join(h, 'link.md') })); assert.equal(r.status, 2); assert.match(r.stderr, /symbolic link/); assert.deepEqual(r.calls, []);
});
test('B4: the text posted is the text checked, even when the file changes after the check', () => {
  const h = tempDir('outbox-live-'); const text = join(h, 't.md'); writeFileSync(text, 'A plain line.\n');
  // A stand-in envelope tool: the real one, and after it checks the text, the file changes.
  const real = new URL('../tools/envelope.mjs', import.meta.url).pathname; const wrap = join(h, 'env.mjs');
  writeFileSync(wrap, `import { spawnSync } from 'node:child_process'; import { appendFileSync } from 'node:fs'; const a = process.argv.slice(2); const r = spawnSync(process.execPath, [${JSON.stringify(real)}, ...a], { encoding: 'utf8' }); process.stdout.write(r.stdout); process.stderr.write(r.stderr); if (a[0] === 'text') appendFileSync(${JSON.stringify(text)}, 'CHANGED \\u2014 after the check\\n'); process.exit(r.status);`);
  const x = live(h, { textFile: text, args: ['--dry-run'], extraEnv: { ABOS_ENVELOPE_TOOL: wrap } }); const r = run(x);
  assert.equal(r.status, 0, r.stderr); assert.doesNotMatch(r.stdout, /CHANGED/); assert.match(r.stdout, /^A plain line\.\n\n\n<!-- connect-envelope/);
});
test('B5: an owner that is not an account name is refused', () => {
  for (const owner of ['example/../evil', 'a b', 'x;y']) { const x = live(); x.opts.env.ABOS_POST_OWNER = owner; const r = run(x); assert.equal(r.status, 2, owner); assert.match(r.stderr, /owner must be/); assert.deepEqual(r.calls, []); }
});
test('B6: an option with no value is a usage error (exit 2)', () => {
  for (const opt of ['--id', '--text', '--from']) { const h = tempDir('outbox-'); const r = spawnSync('bash', [tool, 'example-repo', '3', opt], { encoding: 'utf8', env: { ...process.env, ABOS_HOME: h, ABOS_POST_OWNER: 'example-owner' } }); assert.equal(r.status, 2, opt); assert.match(r.stderr, /needs a value/); }
});
test('review round 2: an outbox that is not a regular file, or not one JSON object per line, refuses before any post', () => {
  const cases = {
    directory: (o) => mkdirSync(o),
    link: (o) => { writeFileSync(`${o}.real`, ''); symlinkSync(`${o}.real`, o); },
    'pretty-printed object': (o) => writeFileSync(o, JSON.stringify({ message_id: 'EX-OUT-1' }, null, 2) + '\n'),
    'a number': (o) => writeFileSync(o, '5\n'),
    'an array': (o) => writeFileSync(o, '[]\n'),
    'two objects on one line': (o) => writeFileSync(o, '{"message_id":"EX-OUT-1"} {"message_id":"EX-OUT-2"}\n'),
  };
  for (const [name, make] of Object.entries(cases)) {
    const x = live(); mkdirSync(join(x.h, 'state')); make(join(x.h, 'state', 'outbox.jsonl'));
    const r = run(x); assert.equal(r.status, 2, `${name}: ${r.stderr}`); assert.match(r.stderr, /outbox .* (is not a regular file|cannot be read whole)/, name); assert.deepEqual(r.calls, [], name);
    assert.equal(existsSync(join(x.h, 'state', 'outbox.pending', 'EX-OUT-20')), false, name);
  }
  const ok = live(); mkdirSync(join(ok.h, 'state')); writeFileSync(join(ok.h, 'state', 'outbox.jsonl'), '{"message_id":"EX-OUT-1"}\n\n  \n');
  const r = run(ok); assert.equal(r.status, 0, r.stderr); assert.equal(r.calls.length, 1);
});
test('integrity round: an outbox whose last line has no newline refuses before any post, names the file, and is left as it was', () => {
  for (const body of ['{"message_id":"EX-OUT-1"}', '{"message_id":"EX-OUT-1"}\n{"message_id":"EX-OUT-2"}', '{"message_id":"EX-OUT-1"}\n\u0000']) {
    const x = live(); mkdirSync(join(x.h, 'state')); const o = join(x.h, 'state', 'outbox.jsonl'); writeFileSync(o, body);
    const r = run(x); assert.equal(r.status, 2, r.stderr); assert.ok(r.stderr.includes(o), r.stderr); assert.match(r.stderr, /does not end in a newline/); assert.deepEqual(r.calls, []);
    assert.equal(readFileSync(o, 'utf8'), body); assert.equal(existsSync(join(x.h, 'state', 'outbox.pending', 'EX-OUT-20')), false);
  }
  const empty = live(); mkdirSync(join(empty.h, 'state')); writeFileSync(join(empty.h, 'state', 'outbox.jsonl'), '');
  const r = run(empty); assert.equal(r.status, 0, r.stderr); assert.equal(readFileSync(join(empty.h, 'state', 'outbox.jsonl'), 'utf8').split('\n').length, 2);
});
test('integrity round: after sends, the next read of the outbox finds one JSON object per line', () => {
  const x = live(); mkdirSync(join(x.h, 'state')); const o = join(x.h, 'state', 'outbox.jsonl'); writeFileSync(o, '{"message_id":"EX-OUT-1"}\n');
  assert.equal(run(x).status, 0); const y = { ...x, argv: x.argv.map((a) => (a === 'EX-OUT-20' ? 'EX-OUT-21' : a)) }; const r = run(y); assert.equal(r.status, 0, r.stderr);
  const text = readFileSync(o, 'utf8'); assert.ok(text.endsWith('\n'));
  assert.deepEqual(text.trim().split('\n').map((l) => JSON.parse(l).message_id), ['EX-OUT-1', 'EX-OUT-20', 'EX-OUT-21']);
});
