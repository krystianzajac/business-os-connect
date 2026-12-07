import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateRecord, readLog, applyTaps, TAPS } from '../tools/unseen.mjs';
import { tempDir } from './tmp.mjs';

const file = new URL('../fixtures/unseen-answers.example.jsonl', import.meta.url).pathname;
const text = readFileSync(file, 'utf8');
const one = () => structuredClone(JSON.parse(text.split('\n')[1]));
const tool = new URL('../tools/unseen.mjs', import.meta.url).pathname;

test('the example is valid; the later line for an id replaces the earlier one', () => {
  const r = readLog(text);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.records.map((x) => [x.id, x.state]), [['UA-ENG-002', 'open'], ['UA-GTM-001', 'open'], ['UA-ENG-001', 'seen']]);
});
test('every field is required, and no other field is allowed', () => {
  for (const k of ['id', 'asked_at', 'question', 'answer_short', 'answer_ref', 'answered_at', 'state', 'agent', 'why_logged']) { const r = one(); delete r[k]; assert.ok(validateRecord(r).length, k); }
  const r = one(); r.token = 'x'; assert.ok(validateRecord(r).length);
  for (const bad of [null, [], 'x', 5]) assert.ok(validateRecord(bad).length);
});
test('answer_short holds at most 3 lines and 400 characters', () => {
  const at = (s) => { const r = one(); r.answer_short = s; return validateRecord(r).length; };
  for (const ok of ['a', 'a\nb', 'a\nb\nc', 'x'.repeat(400)]) assert.equal(at(ok), 0, JSON.stringify(ok));
  for (const bad of ['', 'a\nb\nc\nd', 'a\rb', 'x'.repeat(401), 'a\n\n\nb']) assert.ok(at(bad), JSON.stringify(bad));
});
test('ids, states, reasons, agents and times are checked', () => {
  const at = (k, v) => { const r = one(); r[k] = v; return validateRecord(r).length; };
  for (const v of ['UA-ENG-001', 'UA-GTM-999']) assert.equal(at('id', v), 0);
  for (const v of ['RR-CMT-001', 'UA-EN-001', 'UA-ENG-1', 'ua-eng-001', 'UA-ENG-0001']) assert.ok(at('id', v), v);
  for (const v of ['open', 'seen', 'followup', 'dropped']) assert.equal(at('state', v), 0);
  for (const v of ['closed', 'Open', '', null]) assert.ok(at('state', v), String(v));
  for (const v of [['slow'], ['moved_on', 'long', 'busy']]) assert.equal(at('why_logged', v), 0);
  for (const v of [[], ['slow', 'slow'], ['trivial'], 'slow']) assert.ok(at('why_logged', v), JSON.stringify(v));
  for (const v of ['engineer', 'agent:X', 'human:']) assert.ok(at('agent', v), v);
  assert.ok(at('asked_at', 'yesterday')); assert.ok(at('answered_at', '2026-01-09'));
  assert.ok(at('answered_at', '2026-01-09T14:00:00Z') && validateRecord({ ...one(), answered_at: '2026-01-09T14:00:00Z' }).some((e) => /before asked_at/.test(e)));
});
test('a bad line is reported by its number, never skipped quietly', () => {
  const r = readLog(`${text}not json\n${JSON.stringify({ ...one(), state: 'closed' })}\n`);
  assert.deepEqual(r.errors.map((e) => e.line), [5, 6]); assert.equal(r.records.length, 3);
});
test('taps set the state: only the three answers, only after the answer was given, the latest tap wins', () => {
  assert.deepEqual(TAPS, { 'Got it': 'seen', 'Ask again': 'followup', 'Not needed': 'dropped' });
  const recs = readLog(text).records;
  const tap = (id, answer, t) => ({ id, answer, at: t, tapped_at: t });
  const out = applyTaps(recs, [tap('UA-ENG-002', 'Ask again', '2026-01-10T08:00:00.000Z'), tap('UA-ENG-002', 'Not needed', '2026-01-10T08:05:00.000Z'), tap('UA-GTM-001', 'Got it', '2026-01-09T16:00:00.000Z'), tap('UA-GTM-001', 'Discuss', '2026-01-10T09:00:00.000Z')]);
  assert.deepEqual(out.map((x) => [x.id, x.state]), [['UA-ENG-002', 'dropped'], ['UA-GTM-001', 'open'], ['UA-ENG-001', 'seen']]);
  assert.equal(recs[0].state, 'open'); // the input is not changed
  assert.deepEqual(applyTaps(recs, null).map((x) => x.state), recs.map((x) => x.state));
});
test('check: exit 0 on the example, 1 on a bad line, 2 without a file', () => {
  assert.equal(spawnSync(process.execPath, [tool, 'check', file]).status, 0);
  const bad = join(tempDir('unseen-'), 'u.jsonl'); writeFileSync(bad, `${text}{"id":"UA-ENG-003"}\n`);
  const r = spawnSync(process.execPath, [tool, 'check', bad], { encoding: 'utf8' }); assert.equal(r.status, 1); assert.match(r.stdout, /"line": 5/);
  assert.equal(spawnSync(process.execPath, [tool, 'check']).status, 2);
});

const NOW = '2026-01-12T15:00:00Z';
test('morning: one gentle line for answers open 3 days or more, after taps; silent when there are none', async () => {
  const { morningLine } = await import('../tools/unseen.mjs');
  assert.equal(morningLine(text, [], NOW), 'One answer from 3 or more days ago may not have reached you: "can we keep the old domain as a redirect?". It is under Answers you haven\'t seen, in Mission Control.', 'UA-ENG-001 is seen; UA-GTM-001 was answered 2 days 22 hours ago');
  assert.match(morningLine(text, [], '2026-01-13T09:30:00Z'), /^2 answers from 3 or more days ago may not have reached you, the oldest "can we keep the old domain as a redirect\?"\. They are under/);
  assert.equal(morningLine(text, [{ id: 'UA-ENG-002', answer: 'Got it', at: '2026-01-11T08:00:00.000Z' }], NOW), null, 'a tap closes it');
  assert.equal(morningLine(text, [], '2026-01-10T09:00:00Z'), null, 'nothing is 3 days old yet');
  assert.equal(morningLine(text, [], NOW, 7), null);
  assert.equal(morningLine('', [], NOW), null);
  assert.equal(morningLine(`${text}junk\n`, [{ id: 'UA-ENG-002', answer: 'Not needed', at: '2026-01-11T08:00:00.000Z' }], NOW), "Answers you haven't seen: One entry in the list could not be read.", 'a bad line is never silent');
  const long = JSON.stringify({ ...one(), id: 'UA-ENG-009', question: `a‮${'x'.repeat(200)}` });
  assert.match(morningLine(`${long}\n`, [], NOW), /"a x{77}\.\.\."/, 'one line of plain text, cut at 80 characters');
});
test('morning on the command line: prints the line, exit 0; a list that cannot be read is said and exits 1', () => {
  const r = spawnSync(process.execPath, [tool, 'morning', file, '--now', NOW], { encoding: 'utf8' }); assert.equal(r.status, 0); assert.match(r.stdout, /^One answer from 3 or more days ago/); assert.equal(r.stdout.trim().split('\n').length, 1);
  const quiet = spawnSync(process.execPath, [tool, 'morning', file, '--now', '2026-01-10T09:00:00Z'], { encoding: 'utf8' }); assert.equal(quiet.status, 0); assert.equal(quiet.stdout, '');
  const dir = tempDir('morning-'); const taps = join(dir, 'answers.jsonl'); writeFileSync(taps, `${JSON.stringify({ id: 'UA-ENG-002', answer: 'Got it', at: '2026-01-11T08:00:00.000Z' })}\n`);
  const tapped = spawnSync(process.execPath, [tool, 'morning', file, '--answers', taps, '--now', NOW], { encoding: 'utf8' }); assert.equal(tapped.status, 0); assert.equal(tapped.stdout, '');
  const gone = spawnSync(process.execPath, [tool, 'morning', join(dir, 'missing.jsonl'), '--now', NOW], { encoding: 'utf8' }); assert.equal(gone.status, 1); assert.equal(gone.stdout, "Answers you haven't seen: the list could not be read.\n");
  const noTaps = spawnSync(process.execPath, [tool, 'morning', file, '--answers', join(dir, 'missing.jsonl'), '--now', NOW], { encoding: 'utf8' }); assert.equal(noTaps.status, 1); assert.match(noTaps.stdout, /^One answer/); assert.match(noTaps.stderr, /may be answered already/);
  assert.equal(spawnSync(process.execPath, [tool, 'morning', file, '--now', 'soon']).status, 2);
});
