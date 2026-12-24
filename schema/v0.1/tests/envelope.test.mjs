import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { validate, render, extract } from '../tools/envelope.mjs';
const fx = new URL('../fixtures/', import.meta.url).pathname;
const read = (...p) => JSON.parse(readFileSync(join(fx, ...p), 'utf8'));
const received = read('received-directory.json');

for (const f of readdirSync(join(fx, 'valid'))) test(`valid: ${f}`, () => assert.deepEqual(validate(read('valid', f)).errors, []));
for (const f of readdirSync(join(fx, 'invalid'))) test(`invalid: ${f}`, () => assert.equal(validate(read('invalid', f)).valid, false));

test('authenticated only when trusted transport identity maps to the claimed sender', () => {
  const env = read('valid', 'question-legacy-id.json');
  assert.equal(validate(env).authenticated, false, 'no trusted context means unauthenticated');
  assert.equal(validate(env, received).authenticated, true);
});
test('spoof: claimed sender does not match the observed transport identity', () => {
  const env = { ...read('valid', 'question-legacy-id.json'), from: 'agent:example-architect', to: ['agent:example-engineer'] };
  const r = validate(env, received);
  assert.equal(r.valid, false); assert.ok(r.errors.some((e) => /possible spoof/.test(e)));
});
test('unknown sender is rejected when a directory is supplied', () => {
  const env = { ...read('valid', 'question-legacy-id.json'), from: 'agent:stranger' };
  assert.ok(validate(env, received).errors.some((e) => /not in the verified directory/.test(e)));
});
test('malformed input never throws', () => {
  for (const x of [null, undefined, 42, 'text', [], [1]]) assert.equal(validate(x).valid, false);
  assert.equal(validate(read('valid', 'question-legacy-id.json'), null).valid, false);
  for (const x of [null, 5, '', 'no block', '<!-- connect-envelope v0.1 -->\n```json\n{bad\n```']) assert.ok(extract(x).error);
});
test('render then extract round-trips and still validates', () => {
  const env = read('valid', 'result-with-evidence.json');
  const md = `Human-readable summary first.\n\n${render(env)}\n\nMore prose.`;
  const out = extract(md);
  assert.deepEqual(out.envelope, env); assert.equal(validate(out.envelope).valid, true);
});
test('a figure status is not an evidence label (one field, one meaning)', () => {
  const env = read('invalid', 'figure-status-evidence-label.json');
  assert.equal(validate(env).valid, false);
  assert.deepEqual(validate({ ...env, evidence: [{ ...env.evidence[0], label: 'TESTED LOCALLY' }] }).errors, []);
});
test('an ACK cannot request a reply (loop prevention)', () => {
  assert.ok(validate(read('invalid', 'ack-expects-reply.json')).errors.length > 0);
});

import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tempDir } from './tmp.mjs';
test('render CLI refuses an invalid envelope (cannot be posted by accident)', () => {
  const dir = tempDir('env-');
  const bad = { ...read('valid', 'question-legacy-id.json'), label: 'x'.repeat(65) };
  writeFileSync(join(dir, 'bad.json'), JSON.stringify(bad));
  const tool = new URL('../tools/envelope.mjs', import.meta.url).pathname;
  const r = spawnSync(process.execPath, [tool, 'render', join(dir, 'bad.json')], { encoding: 'utf8' });
  assert.notEqual(r.status, 0); assert.equal(r.stdout, ''); assert.match(r.stderr, /refusing/);
});
