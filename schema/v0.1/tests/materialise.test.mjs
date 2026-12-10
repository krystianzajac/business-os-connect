// Every rule makes its own records: one occurrence per period, once, from the moment its period opens (ready_at).
// A period that passed with no record gets one now, as missed, so it shows late until it is done or settled.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './tmp.mjs';
import { validateOccurrence, assess } from '../tools/schedule.mjs';
import { dueOccurrences, materialise } from '../tools/commit.mjs';

const OWNER = 'human:example-owner'; const DEPUTY = 'agent:example-worker';
const weekly = (o = {}) => ({
  id: 'RR-OPS-001', title: 'Weekly grooming', function: 'operations', owner: OWNER, deputy: DEPUTY,
  entity: 'Example Ltd', jurisdiction: 'GB', timezone: 'Europe/London', source: 'https://example.invalid/policy', due_time: '09:30',
  rule: { kind: 'calendar', rrule: 'FREQ=WEEKLY;BYDAY=MO', dtstart: '2026-03-02' }, lead_time: 'PT2H',
  acceptance_evidence: 'Decisions recorded', automation: { status: 'NOT_AUTOMATED', fallback_owner: OWNER }, protected: false, ...o,
});
const ids = (xs) => xs.map((o) => o.occurrence_id);

test('a period that has opened gets one record: scheduled before its due time, missed after it, owned by the rule\'s owner', () => {
  // Monday 23 March 2026, 08:00 London (GMT): ready since 07:30, due 09:30.
  const [o] = dueOccurrences([weekly({ active_from: '2026-03-23' })], [], '2026-03-23T08:00:00Z');
  assert.deepEqual(o, { occurrence_id: 'RR-OPS-001@2026-03-23', responsibility_id: 'RR-OPS-001', ready_at: '2026-03-23T07:30:00.000Z', due_at: '2026-03-23T09:30:00.000Z', owner: OWNER, state: 'scheduled', last_change_at: '2026-03-23T08:00:00.000Z' });
  assert.deepEqual(validateOccurrence(o).errors, []);
  const late = dueOccurrences([weekly()], [], '2026-03-25T22:00:00Z', { lookbackDays: 10 });
  assert.deepEqual(ids(late), ['RR-OPS-001@2026-03-16', 'RR-OPS-001@2026-03-23']);
  for (const x of late) { assert.equal(x.state, 'missed'); assert.match(x.change_reason, /no record/); assert.deepEqual(validateOccurrence(x).errors, []); }
});

test('the due boundary is assess\'s own: just before and exactly at the due time it is scheduled and still ahead; just after, missed', () => {
  const at = (now) => { const [o] = dueOccurrences([weekly({ active_from: '2026-03-23' })], [], now); const ex = assess([weekly({ active_from: '2026-03-23' })], [o], now).responsibilities[0].exceptions.filter((e) => e.kind === 'missed'); return [o.state, ex.length]; };
  assert.deepEqual(at('2026-03-23T09:29:59.999Z'), ['scheduled', 0]);
  assert.deepEqual(at('2026-03-23T09:30:00.000Z'), ['scheduled', 0], 'at the due time: still ahead, as assess says');
  assert.deepEqual(at('2026-03-23T09:30:00.001Z'), ['missed', 1]);
  const zero = weekly({ active_from: '2026-03-23', lead_time: 'PT0S' }); const [o] = dueOccurrences([zero], [], '2026-03-23T09:30:00Z');
  assert.equal(o.state, 'scheduled', 'a zero-lead period is not missed on the tick it opens');
});

test('nothing before the period opens, nothing before active_from, nothing older than the lookback', () => {
  assert.deepEqual(dueOccurrences([weekly()], [], '2026-03-23T07:29:00Z', { lookbackDays: 3 }), [], 'not ready until 07:30');
  assert.deepEqual(ids(dueOccurrences([weekly({ active_from: '2026-03-20' })], [], '2026-03-25T00:00:00Z', { lookbackDays: 30 })), ['RR-OPS-001@2026-03-23']);
  assert.deepEqual(ids(dueOccurrences([weekly()], [], '2026-03-25T00:00:00Z', { lookbackDays: 5 })), ['RR-OPS-001@2026-03-23']);
});

test('once: a record in any state stops a second one, and a second run adds nothing', () => {
  const now = '2026-03-25T00:00:00Z';
  for (const state of ['scheduled', 'completed', 'cancelled', 'missed', 'superseded']) {
    const have = [{ occurrence_id: 'RR-OPS-001@2026-03-23', responsibility_id: 'RR-OPS-001', state }];
    assert.deepEqual(dueOccurrences([weekly()], have, now, { lookbackDays: 3 }), [], state);
  }
  const first = dueOccurrences([weekly()], [], now, { lookbackDays: 30 });
  assert.deepEqual(dueOccurrences([weekly()], first, now, { lookbackDays: 30 }), []);
});

test('every kind of rule, and only valid responsibilities; a one-off without a record gets one too', () => {
  const rs = [
    weekly(),
    weekly({ id: 'RR-PM-001', rule: { kind: 'calendar', rrule: 'FREQ=DAILY', dtstart: '2026-03-20' }, due_time: '08:00', lead_time: 'PT1H' }),
    weekly({ id: 'RR-IT-001', rule: { kind: 'business_day', ordinal: 1 }, due_time: '12:00', lead_time: 'P2D' }),
    weekly({ id: 'RR-CMT-001', rule: { kind: 'one_off', date: '2026-03-24' }, due_time: '17:00', lead_time: 'PT0S' }),
    weekly({ id: 'RR-BAD-001', owner: 'nobody' }),
  ];
  const got = ids(dueOccurrences(rs, [], '2026-03-25T00:00:00Z', { lookbackDays: 6 }));
  assert.deepEqual(got.filter((x) => x.startsWith('RR-PM-')), ['RR-PM-001@2026-03-20', 'RR-PM-001@2026-03-21', 'RR-PM-001@2026-03-22', 'RR-PM-001@2026-03-23', 'RR-PM-001@2026-03-24']);
  assert.ok(got.includes('RR-OPS-001@2026-03-23')); assert.ok(got.includes('RR-CMT-001@2026-03-24'));
  assert.ok(!got.some((x) => x.startsWith('RR-IT-')), 'first business day of April is not open yet');
  assert.ok(!got.some((x) => x.startsWith('RR-BAD-')), 'an invalid responsibility makes nothing');
});

test('after materialising, the missed period is a record of its own: assess reports it from the record, not from the rule alone', () => {
  const now = '2026-03-25T00:00:00Z'; const made = dueOccurrences([weekly()], [], now, { lookbackDays: 3 });
  const ex = assess([weekly()], made, now, { lookbackDays: 3 }).responsibilities[0].exceptions.filter((e) => e.kind === 'missed');
  assert.deepEqual(ex.map((e) => [e.occurrence_id, e.detail]), [['RR-OPS-001@2026-03-23', 'due 2026-03-23T09:30:00.000Z passed; state missed, no verified completion']]);
});

test('materialise appends under the lock, prints what it made, and a second run changes nothing', () => {
  const d = tempDir('materialise-'); const f = { responsibilities: join(d, 'r.json'), occurrences: join(d, 'o.json') };
  writeFileSync(f.responsibilities, JSON.stringify([weekly({ active_from: '2026-03-23' })])); writeFileSync(f.occurrences, JSON.stringify([{ keep: 'me' }]));
  assert.deepEqual(ids(materialise(f, '2026-03-25T00:00:00Z', { lookbackDays: 3 })), ['RR-OPS-001@2026-03-23']);
  const after = readFileSync(f.occurrences, 'utf8'); assert.equal(JSON.parse(after).length, 2); assert.deepEqual(JSON.parse(after)[0], { keep: 'me' });
  const cli = (now) => spawnSync(process.execPath, [new URL('../tools/commit.mjs', import.meta.url).pathname, 'materialise', '--responsibilities', f.responsibilities, '--occurrences', f.occurrences, '--now', now], { encoding: 'utf8' });
  const again = cli('2026-03-25T00:00:00Z'); assert.equal(again.status, 0, again.stderr); assert.deepEqual(JSON.parse(again.stdout), []);
  assert.equal(readFileSync(f.occurrences, 'utf8'), after, 'file untouched when nothing is new');
  const next = cli('2026-03-30T08:00:00Z'); assert.equal(next.status, 0, next.stderr); assert.deepEqual(ids(JSON.parse(next.stdout)), ['RR-OPS-001@2026-03-30']);
  assert.equal(cli('soon').status, 1, 'an unreadable time is refused');
});
