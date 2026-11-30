import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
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
