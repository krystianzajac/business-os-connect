import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateRecord, readLog, applyTaps, revisionOf, receiptShape, isTime, RECEIPT_TIMES, TAPS } from '../tools/unseen.mjs';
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
  for (const k of ['id', 'asker', 'asked_at', 'question', 'answer_short', 'answer_ref', 'answered_at', 'state', 'agent', 'why_logged']) { const r = one(); delete r[k]; assert.ok(validateRecord(r).length, k); }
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
const OWNER = 'human:example-owner'; const MC = { asker: OWNER, channels: ['mission-control'] };
const tap = (id, answer, t, o = {}) => ({ id, answer, at: t, tapped_at: t, via: 'mission-control', occurrence_id: `${id}@${{ 'UA-ENG-002': '2026-01-09', 'UA-GTM-001': '2026-01-09', 'UA-ENG-001': '2026-01-08' }[id]}`, ...o });
test('taps set the state: only the three answers, only after the answer was given, the latest tap wins', () => {
  assert.deepEqual(TAPS, { 'Got it': 'seen', 'Ask again': 'followup', 'Not needed': 'dropped' });
  const recs = readLog(text).records;
  const out = applyTaps(recs, [tap('UA-ENG-002', 'Ask again', '2026-01-10T08:00:00.000Z'), tap('UA-ENG-002', 'Not needed', '2026-01-10T08:05:00.000Z'), tap('UA-GTM-001', 'Got it', '2026-01-09T16:00:00.000Z'), tap('UA-GTM-001', 'Discuss', '2026-01-10T09:00:00.000Z')], MC);
  assert.deepEqual(out.map((x) => [x.id, x.state]), [['UA-ENG-002', 'dropped'], ['UA-GTM-001', 'open'], ['UA-ENG-001', 'seen']]);
  assert.equal(recs[0].state, 'open'); // the input is not changed
  assert.deepEqual(applyTaps(recs, null, MC).map((x) => x.state), recs.map((x) => x.state));
});
test('every tapped record round-trips: it is valid, and appending it to the store reads back with its new state', () => {
  const first = readLog(text).records.find((r) => r.id === 'UA-ENG-002');
  for (const [answer, state] of Object.entries(TAPS)) {
    const [after] = applyTaps([first], [tap('UA-ENG-002', answer, '2026-01-10T08:00:00.000Z')], MC);
    assert.deepEqual(validateRecord(after), [], answer); assert.equal(after.state, state);
    const back = readLog(`${text}${JSON.stringify(after)}\n`); assert.deepEqual(back.errors, []); assert.equal(back.records.find((r) => r.id === 'UA-ENG-002').state, state);
  }
});
test('one asker per store: another asker\'s record is an error, and a receipt counts only when bound to the asker', () => {
  const other = JSON.stringify({ ...one(), id: 'UA-ENG-007', asker: 'human:someone-else' });
  assert.match(readLog(`${text}${other}\n`).errors[0].errors[0], /not this store's asker/);
  assert.equal(readLog(text, { asker: 'human:someone-else' }).records.length, 0);
  const recs = readLog(text).records; const got = (rows, o) => applyTaps(recs, rows, o).find((r) => r.id === 'UA-ENG-002').state;
  const t = tap('UA-ENG-002', 'Got it', '2026-01-10T08:00:00.000Z');
  assert.equal(got([t], MC), 'seen');
  assert.equal(got([t], { asker: OWNER }), 'open', 'a channel counts only when the caller lists it');
  assert.equal(got([t], { channels: ['mission-control'] }), 'open', 'no asker, no receipt');
  assert.equal(got([t], { asker: 'human:someone-else', channels: ['mission-control'] }), 'open', 'the record is not that asker\'s');
  assert.equal(got([{ ...t, via: 'telegram', asker: OWNER }], { asker: OWNER }), 'seen', 'a receipt that names the asker');
  assert.equal(got([{ ...t, via: 'telegram', asker: 'human:someone-else' }], { asker: OWNER }), 'open');
  for (const named of ['human:someone-else', null, '', 5]) assert.equal(got([{ ...t, asker: named }], MC), 'open', `an explicit asker ${JSON.stringify(named)} refuses the receipt, even on a listed channel`);
  assert.equal(got([{ ...t, asker: OWNER }], MC), 'seen', 'the same asker on a listed channel counts');
});
test('a receipt is bound to the answer\'s revision, and a revision never changes', () => {
  const recs = readLog(text).records; const r = recs.find((x) => x.id === 'UA-ENG-002'); assert.equal(revisionOf(r), 'UA-ENG-002@2026-01-09');
  for (const occ of [undefined, 'UA-ENG-002', 'UA-ENG-002@2026-01-08', 'UA-ENG-001@2026-01-09']) assert.equal(applyTaps(recs, [tap('UA-ENG-002', 'Got it', '2026-01-10T08:00:00.000Z', { occurrence_id: occ })], MC).find((x) => x.id === 'UA-ENG-002').state, 'open', String(occ));
  for (const [k, v] of [['answer_short', 'Something else.'], ['answered_at', '2026-01-09T15:00:00Z'], ['question', 'other words'], ['answer_ref', 'elsewhere']]) {
    const changed = JSON.stringify({ ...r, [k]: v, state: 'seen' }); const back = readLog(`${text}${changed}\n`);
    assert.match(back.errors[0].errors.join(), new RegExp(`/${k} changed`)); assert.equal(back.records.find((x) => x.id === 'UA-ENG-002').state, 'open', 'the earlier revision stands');
  }
});
test('check: exit 0 on the example, 1 on a bad line, 2 without a file', () => {
  assert.equal(spawnSync(process.execPath, [tool, 'check', file]).status, 0);
  const bad = join(tempDir('unseen-'), 'u.jsonl'); writeFileSync(bad, `${text}{"id":"UA-ENG-003"}\n`);
  const r = spawnSync(process.execPath, [tool, 'check', bad], { encoding: 'utf8' }); assert.equal(r.status, 1); assert.match(r.stdout, /"line": 5/);
  assert.equal(spawnSync(process.execPath, [tool, 'check']).status, 2);
});
test('a malformed receipt never changes an open answer: every field is typed before anything is looked up', () => {
  const recs = readLog(text).records; const state = (rows) => applyTaps(recs, rows, MC).find((r) => r.id === 'UA-ENG-002').state;
  const t = tap('UA-ENG-002', 'Got it', '2026-01-10T08:00:00.000Z'); assert.equal(state([t]), 'seen');
  for (const o of [{ answer: ['Got it'] }, { occurrence_id: ['UA-ENG-002@2026-01-09'] }, { id: ['UA-ENG-002'] }, { occurrence_id: '' }, { occurrence_id: 'UA-ENG-002@soon' }, { asker: '' }, { asker: ['human:example-owner'] }, { via: ['mission-control'] }, { at: undefined, tapped_at: ['2026-01-10T08:00:00.000Z'] }]) assert.equal(state([{ ...t, ...o }]), 'open', JSON.stringify(o));
  for (const bad of [null, [], ['UA-ENG-002', 'Got it'], 'UA-ENG-002']) assert.equal(state([bad]), 'open');
});
test('the shared cases: the validator judges each as the fixture says (Mission Control runs the same file)', () => {
  const { cases } = JSON.parse(readFileSync(new URL('../fixtures/unseen-answer-cases.json', import.meta.url), 'utf8'));
  assert.ok(cases.length >= 30);
  for (const c of cases) assert.equal(validateRecord(c.record).length === 0, c.valid, c.name);
});
test('every time field of a receipt must be a time, or the tap is refused; at stands in only when tapped_at is absent', () => {
  const recs = readLog(text).records; const state = (rows) => applyTaps(recs, rows, MC).find((r) => r.id === 'UA-ENG-002').state;
  const t = tap('UA-ENG-002', 'Got it', '2026-01-10T08:00:00.000Z');
  const noTap = { ...t }; delete noTap.tapped_at; assert.equal(state([noTap]), 'seen', 'no tapped_at: the collection time stands in');
  const BAD = [5, null, '', 'soon', ['2026-01-10T08:00:00.000Z'], '2026-01-10', '2026-01-10 08:00:00Z', '2026-02-30T08:00:00Z', '2026-01-10T24:00:00Z', '2026-01-10T08:00:00+0100', '2026-01-10t08:00:00z'];
  assert.deepEqual(RECEIPT_TIMES, ['at', 'tapped_at']);
  for (const k of RECEIPT_TIMES) for (const v of BAD) { const r = { ...t, [k]: v }; assert.equal(receiptShape(r), false, `${k}=${JSON.stringify(v)}`); assert.equal(state([r]), 'open', `${k}=${JSON.stringify(v)}`); }
  const noAt = { ...t }; delete noAt.at; assert.equal(receiptShape(noAt), false, 'at is required'); assert.equal(state([noAt]), 'open');
  for (const v of ['2026-01-10T08:00:00Z', '2026-01-10T09:00:00+01:00', '2024-02-29T08:00:00.5Z']) assert.equal(isTime(v), true, v);
});
