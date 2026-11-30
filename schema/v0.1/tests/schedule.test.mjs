import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './tmp.mjs';
import { spawnSync } from 'node:child_process';
import { validateResponsibility, validateOccurrence, assess, forwardCalendar, expectedDues, checkerStatus, DEFAULT_ACTIVITY_GAP } from '../tools/schedule.mjs';
import { registerCommitment, unregisteredWork } from '../tools/commit.mjs';

const OWNER = 'human:example-owner'; const DEPUTY = 'human:example-deputy'; const AGENT = 'agent:example-worker';
const resp = (o = {}) => ({
  id: 'RR-OPS-001', title: 'Weekly stock reconciliation', function: 'operations', owner: OWNER, deputy: DEPUTY,
  entity: 'Example Ltd', jurisdiction: 'GB', timezone: 'Europe/London', source: 'https://example.invalid/ops-policy', due_time: '09:00',
  rule: { kind: 'calendar', rrule: 'FREQ=WEEKLY;BYDAY=MO', dtstart: '2026-01-05' }, lead_time: 'P1D',
  acceptance_evidence: 'Signed reconciliation report', automation: { status: 'AUTOMATED', trigger: 'native cron, Mondays 08:00' }, protected: false, ...o,
});
const occ = (o = {}) => ({
  occurrence_id: 'RR-OPS-001@2026-03-23', responsibility_id: 'RR-OPS-001', ready_at: '2026-03-22T09:00:00Z', due_at: '2026-03-23T09:00:00Z',
  owner: AGENT, state: 'scheduled', last_change_at: '2026-03-20T09:00:00Z', ...o,
});
const EVIDENCE = [{ ref: 'https://example.invalid/reports/42', observed_at: '2026-03-23T08:30:00Z' }];
const kinds = (r) => r.exceptions.map((e) => e.kind).sort();
const dues = (r, from, to) => expectedDues(r, Date.parse(from), Date.parse(to)).map((e) => e.due_at);
const one = (rs, os, now, opts) => assess(rs, os, now, opts).responsibilities[0];

test('example responsibility and occurrence are valid; strict schema rejects extras and bad values', () => {
  assert.deepEqual(validateResponsibility(resp()).errors, []);
  assert.deepEqual(validateOccurrence(occ()).errors, []);
  for (const bad of [{ id: 'FIN-1' }, { token: 'x' }, { timezone: 'Europe/Atlantis' }, { owner: 'finance team' }, { deputy: OWNER },
    { rule: { kind: 'calendar', rrule: 'FREQ=YEARLY', dtstart: '2026-01-01' } }, { lead_time: '1 day' }, { rule: { kind: 'business_day', ordinal: 0 } }]) {
    assert.equal(validateResponsibility(resp(bad)).valid, false, JSON.stringify(bad));
  }
  assert.equal(validateOccurrence(occ({ occurrence_id: 'RR-FIN-009@2026-03-23' })).valid, false, 'id must belong to the responsibility');
  assert.equal(validateOccurrence(occ({ ready_at: '2026-03-24T09:00:00Z' })).valid, false);
  assert.equal(validateOccurrence(occ({ state: 'done' })).valid, false);
  assert.equal(validateResponsibility(null).valid, false); assert.equal(validateOccurrence(42).valid, false);
});

test('statutory date: fixed_date needs verified_by, and is refused while jurisdiction is unknown', () => {
  const filing = { id: 'RR-LEG-001', function: 'legal', title: 'Annual confirmation filing', protected: true };
  assert.equal(validateResponsibility(resp({ ...filing, rule: { kind: 'fixed_date', date: '2026-06-30' } })).valid, false);
  assert.deepEqual(validateResponsibility(resp({ ...filing, rule: { kind: 'fixed_date', date: '2026-06-30', verified_by: OWNER } })).errors, []);
  const unknown = validateResponsibility(resp({ ...filing, jurisdiction: 'unknown', rule: { kind: 'fixed_date', date: '2026-06-30', verified_by: OWNER } }));
  assert.ok(unknown.errors.some((e) => /jurisdiction is unknown/.test(e)));
  const pending = resp({ ...filing, jurisdiction: 'unknown', rule: { kind: 'event', event_type: 'jurisdiction_confirmed' } });
  assert.deepEqual(validateResponsibility(pending).errors, []);
  const r = one([pending], [], '2026-03-01T12:00:00Z');
  assert.equal(r.next_due, null, 'no due date is invented'); assert.deepEqual(kinds(r), []);
});

test('content prepared but publication awaiting authority is not completion; later it is missed', () => {
  const post = resp({ id: 'RR-GTM-001', function: 'gtm', title: 'Weekly blog post', active_from: '2026-03-25', rule: { kind: 'calendar', rrule: 'FREQ=WEEKLY;BYDAY=TH', dtstart: '2026-01-01' } });
  const o = occ({ occurrence_id: 'RR-GTM-001@2026-03-26', responsibility_id: 'RR-GTM-001', ready_at: '2026-03-25T09:00:00Z', due_at: '2026-03-26T09:00:00Z',
    state: 'awaiting_authority', evidence: [{ ref: 'https://example.invalid/drafts/7', observed_at: '2026-03-25T10:00:00Z', note: 'draft prepared' }] });
  const before = one([post], [o], '2026-03-25T12:00:00Z');
  assert.equal(before.last_verified_completion, null);
  assert.equal(before.upcoming[0].state, 'awaiting_authority'); assert.equal(before.next_due, '2026-03-26T09:00:00.000Z');
  assert.deepEqual(kinds(before), []);
  const after = one([post], [o], '2026-03-26T12:00:00Z');
  assert.ok(after.exceptions.some((e) => e.kind === 'missed' && /awaiting_authority/.test(e.detail)));
});

test('missed wake is detected from records alone, with no worker involvement', () => {
  const r = one([resp()], [], '2026-03-24T12:00:00Z', { lookbackDays: 10 });
  const missed = r.exceptions.filter((e) => e.kind === 'missed').map((e) => e.occurrence_id);
  assert.deepEqual(missed, ['RR-OPS-001@2026-03-16', 'RR-OPS-001@2026-03-23']);
  assert.equal(one([resp({ active_from: '2026-03-20' })], [], '2026-03-24T12:00:00Z', { lookbackDays: 10 }).exceptions.length, 1, 'nothing expected before active_from');
  const ok = one([resp()], [occ({ state: 'completed', evidence: EVIDENCE })], '2026-03-24T12:00:00Z', { lookbackDays: 3 });
  assert.deepEqual(kinds(ok), []); assert.equal(ok.last_verified_completion.occurrence_id, 'RR-OPS-001@2026-03-23');
});

test('crash after dispatch leaves unknown: never completed, never missed, never auto-retried', () => {
  assert.equal(validateOccurrence(occ({ state: 'unknown' })).valid, false, 'unknown requires the dispatch_key');
  const o = occ({ state: 'unknown', dispatch_key: 'dispatch-ops-0323' });
  assert.deepEqual(validateOccurrence(o).errors, []);
  const r = one([resp()], [o], '2026-03-24T12:00:00Z', { lookbackDays: 3 });
  assert.deepEqual(kinds(r), ['unknown_outcome']);
  assert.match(r.exceptions[0].detail, /never auto-retried/);
  assert.equal(r.last_verified_completion, null);
  const running = one([resp()], [occ({ state: 'running', dispatch_key: 'dispatch-ops-0323', last_activity_at: '2026-03-24T11:30:00Z' })], '2026-03-24T12:00:00Z', { lookbackDays: 3 });
  assert.deepEqual(kinds(running), ['overdue_running']);
});

test('deputy is shown when the owner is absent; nobody available is no_owner', () => {
  assert.equal(one([resp()], [], '2026-03-22T12:00:00Z', { unavailable: [OWNER], lookbackDays: 1 }).acting_owner, DEPUTY);
  const none = one([resp()], [], '2026-03-22T12:00:00Z', { unavailable: [OWNER, DEPUTY], lookbackDays: 1 });
  assert.equal(none.acting_owner, null); assert.deepEqual(kinds(none), ['no_owner']);
  const solo = resp({ protected: true }); delete solo.deputy;
  assert.deepEqual(kinds(one([solo], [], '2026-03-22T12:00:00Z', { lookbackDays: 1 })), ['owner_without_deputy']);
});

test('DST week in Europe/London: 09:00 local is 09:00Z before and 08:00Z after the change', () => {
  assert.deepEqual(dues(resp(), '2026-03-20T00:00:00Z', '2026-04-01T00:00:00Z'), ['2026-03-23T09:00:00.000Z', '2026-03-30T08:00:00.000Z']);
  const daily = resp({ rule: { kind: 'calendar', rrule: 'FREQ=DAILY', dtstart: '2026-03-27' } });
  assert.deepEqual(dues(daily, '2026-03-27T00:00:00Z', '2026-03-31T00:00:00Z'), ['2026-03-27T09:00:00.000Z', '2026-03-28T09:00:00.000Z', '2026-03-29T08:00:00.000Z', '2026-03-30T08:00:00.000Z']);
});

test('month end and business days: last business day, holidays, short months, ordinal weekdays', () => {
  const close = resp({ id: 'RR-FIN-001', function: 'finance', rule: { kind: 'business_day', ordinal: -1 } });
  assert.deepEqual(dues(close, '2026-02-01T00:00:00Z', '2026-04-01T00:00:00Z'), ['2026-02-27T09:00:00.000Z', '2026-03-31T08:00:00.000Z']);
  assert.deepEqual(dues(close, '2026-10-01T00:00:00Z', '2026-11-01T00:00:00Z'), ['2026-10-30T09:00:00.000Z'], 'Sat 31 Oct, after the October change');
  const first = resp({ rule: { kind: 'business_day', ordinal: 1, months: [8], holidays: ['2026-08-03'] } });
  assert.deepEqual(dues(first, '2026-07-01T00:00:00Z', '2026-09-30T00:00:00Z'), ['2026-08-04T08:00:00.000Z'], 'Sat 1 Aug, holiday Mon 3 Aug');
  const last = resp({ rule: { kind: 'calendar', rrule: 'FREQ=MONTHLY;BYMONTHDAY=-1', dtstart: '2026-01-31' } });
  assert.deepEqual(dues(last, '2026-02-01T00:00:00Z', '2026-03-01T00:00:00Z'), ['2026-02-28T09:00:00.000Z']);
  const d31 = resp({ rule: { kind: 'calendar', rrule: 'FREQ=MONTHLY;BYMONTHDAY=31', dtstart: '2026-01-31' } });
  assert.equal(dues(d31, '2026-02-01T00:00:00Z', '2026-07-01T00:00:00Z').length, 2, 'only March and May have a 31st');
  const lastFri = resp({ rule: { kind: 'calendar', rrule: 'FREQ=MONTHLY;INTERVAL=3;BYDAY=-1FR', dtstart: '2026-01-01' } });
  assert.deepEqual(dues(lastFri, '2026-01-01T00:00:00Z', '2026-05-01T00:00:00Z'), ['2026-01-30T09:00:00.000Z', '2026-04-24T08:00:00.000Z']);
  const rel = resp({ rule: { kind: 'relative', event: 'Board resolution EX-1', offset: 'P14D', direction: 'after', event_at: '2026-03-20T10:00:00Z' } });
  assert.deepEqual(expectedDues(rel, 0, Date.parse('2027-01-01T00:00:00Z')).map((e) => e.occurrence_id), ['RR-OPS-001@2026-04-03']);
});

test('completion without evidence is rejected and treated as not completed', () => {
  const o = occ({ state: 'completed' });
  assert.equal(validateOccurrence(o).valid, false); assert.equal(validateOccurrence(occ({ state: 'completed', evidence: [] })).valid, false);
  const r = one([resp()], [o], '2026-03-24T12:00:00Z', { lookbackDays: 3 });
  assert.deepEqual(kinds(r), ['completed_without_evidence', 'missed']); assert.equal(r.last_verified_completion, null);
});

test('NOT_AUTOMATED is reported with its fallback owner as information, not an error', () => {
  const manual = resp({ automation: { status: 'NOT_AUTOMATED', fallback_owner: OWNER } });
  const r = one([manual], [], '2026-03-22T12:00:00Z', { lookbackDays: 1 });
  assert.deepEqual(r.exceptions, [{ kind: 'not_automated', level: 'info', occurrence_id: null, detail: `NOT AUTOMATED: fallback owner ${OWNER}` }]);
  assert.equal(validateResponsibility(resp({ automation: { status: 'NOT_AUTOMATED' } })).valid, false, 'fallback owner is required');
});

test('duplicate dispatch and duplicate occurrence records are detected', () => {
  const a = occ({ state: 'completed', evidence: EVIDENCE, dispatch_key: 'dispatch-ops-x' });
  const b = occ({ occurrence_id: 'RR-OPS-001@2026-03-30', due_at: '2026-03-30T08:00:00Z', ready_at: '2026-03-29T08:00:00Z', state: 'running', dispatch_key: 'dispatch-ops-x' });
  const r = one([resp()], [a, b, structuredClone(a)], '2026-03-24T12:00:00Z', { lookbackDays: 3 });
  const dup = r.exceptions.filter((e) => e.kind === 'duplicate').map((e) => e.detail);
  assert.ok(dup.some((d) => /share occurrence_id/.test(d))); assert.ok(dup.some((d) => /dispatch_key dispatch-ops-x used by 3/.test(d)));
});

test('protected silent deferral or cancellation is detected; a stated reason is not', () => {
  const p = resp({ protected: true });
  const moved = occ({ due_at: '2026-03-27T09:00:00Z' });
  assert.deepEqual(kinds(one([p], [moved], '2026-03-22T12:00:00Z', { lookbackDays: 1 })), ['silent_change']);
  assert.deepEqual(kinds(one([p], [{ ...moved, change_reason: 'Owner approved deferral, ref EX-7' }], '2026-03-22T12:00:00Z', { lookbackDays: 1 })), []);
  assert.deepEqual(kinds(one([p], [occ({ state: 'cancelled' })], '2026-03-24T12:00:00Z', { lookbackDays: 3 })), ['silent_change']);
  assert.deepEqual(kinds(one([resp()], [moved], '2026-03-22T12:00:00Z', { lookbackDays: 1 })), [], 'unprotected items may move');
});

test('forward calendar lists upcoming items in order with an exception queue, action first', () => {
  const manual = resp({ id: 'RR-FIN-002', function: 'finance', automation: { status: 'NOT_AUTOMATED', fallback_owner: OWNER }, rule: { kind: 'one_off', date: '2026-03-25' } });
  const a = assess([resp(), manual, { id: 'RR-BAD-001' }], [occ({ responsibility_id: 'RR-XYZ-001', occurrence_id: 'RR-XYZ-001@2026-03-23' })], '2026-03-24T12:00:00Z', { lookbackDays: 3 });
  assert.equal(a.invalid.length, 1); assert.deepEqual(a.orphans, ['RR-XYZ-001@2026-03-23']);
  const cal = forwardCalendar(a, 14);
  assert.deepEqual(cal.items.map((i) => i.occurrence_id), ['RR-FIN-002@2026-03-25', 'RR-OPS-001@2026-03-30', 'RR-OPS-001@2026-04-06']);
  assert.deepEqual(cal.exceptions.map((e) => e.kind).sort(), ['invalid_responsibility', 'missed', 'not_automated', 'orphan_record']);
});

test('CLI assess prints JSON and exits 1 on action exceptions, 0 when only notes', () => {
  const dir = tempDir('sched-');
  const run = (rs, os) => {
    writeFileSync(join(dir, 'r.json'), JSON.stringify(rs)); writeFileSync(join(dir, 'o.json'), JSON.stringify(os));
    return spawnSync(process.execPath, [new URL('../tools/schedule.mjs', import.meta.url).pathname, 'assess', join(dir, 'r.json'), join(dir, 'o.json'), '--now', '2026-03-24T12:00:00Z', '--json'], { encoding: 'utf8' });
  };
  const bad = run([resp()], []);
  assert.equal(bad.status, 1); assert.ok(JSON.parse(bad.stdout).responsibilities[0].exceptions.some((e) => e.kind === 'missed'));
  const manual = resp({ automation: { status: 'NOT_AUTOMATED', fallback_owner: OWNER }, rule: { kind: 'one_off', date: '2026-04-01' } });
  assert.equal(run([manual], []).status, 0);
  assert.equal(spawnSync(process.execPath, [new URL('../tools/schedule.mjs', import.meta.url).pathname]).status, 2);
});

test('next due skips an occurrence already completed early', () => {
  const r = resp({ id: 'RR-OPS-002', rule: { kind: 'calendar', rrule: 'FREQ=WEEKLY;BYDAY=MO', dtstart: '2026-01-05' }, active_from: '2026-03-01' });
  const done = occ({ occurrence_id: 'RR-OPS-002@2026-03-23', responsibility_id: 'RR-OPS-002', due_at: '2026-03-23T09:00:00Z', ready_at: '2026-03-22T09:00:00Z', state: 'completed', evidence: ['done early'] });
  const a = assess([r], [done], '2026-03-21T12:00:00Z');
  const row = a.responsibilities[0];
  assert.ok(Date.parse(row.next_due) > Date.parse('2026-03-23T09:00:00Z'), `next due ${row.next_due}`);
});

// ---- liveness, checker heartbeat, register at creation
const RUN = { state: 'running', dispatch_key: 'dispatch-ops-0330', occurrence_id: 'RR-OPS-001@2026-03-30', due_at: '2026-03-30T08:00:00Z', ready_at: '2026-03-29T08:00:00Z' };

test('running with stale last_activity_at past max_activity_gap is stalled, whatever the status flag says', () => {
  const r = one([resp({ max_activity_gap: 'PT30M' })], [occ({ ...RUN, last_change_at: '2026-03-29T09:00:00Z', last_activity_at: '2026-03-29T10:00:00Z' })], '2026-03-29T11:00:00Z', { lookbackDays: 1 });
  assert.deepEqual(kinds(r), ['stalled']); assert.equal(r.exceptions[0].level, 'action'); assert.match(r.exceptions[0].detail, /PT30M/);
  assert.equal(validateOccurrence(occ({ last_activity_at: 'yesterday' })).valid, false);
  assert.equal(validateResponsibility(resp({ max_activity_gap: '2 hours' })).valid, false);
});

test('without last_activity_at, last_change_at is used; default gap is PT2H', () => {
  assert.equal(DEFAULT_ACTIVITY_GAP, 'PT2H');
  const o = occ({ ...RUN, last_change_at: '2026-03-29T08:00:00Z' });
  const late = one([resp()], [o], '2026-03-29T10:01:00Z', { lookbackDays: 1 });
  assert.deepEqual(kinds(late), ['stalled']); assert.match(late.exceptions[0].detail, /PT2H, no last_activity_at/);
  assert.deepEqual(kinds(one([resp()], [o], '2026-03-29T09:59:00Z', { lookbackDays: 1 })), [], 'within the default gap');
});

test('recent activity within the gap is not stalled; completed is never stalled', () => {
  const r = resp({ max_activity_gap: 'PT30M' });
  assert.deepEqual(kinds(one([r], [occ({ ...RUN, last_change_at: '2026-03-29T08:00:00Z', last_activity_at: '2026-03-29T10:45:00Z' })], '2026-03-29T11:00:00Z', { lookbackDays: 1 })), []);
  const done = occ({ ...RUN, state: 'completed', evidence: EVIDENCE, last_change_at: '2026-03-20T08:00:00Z', last_activity_at: '2026-03-20T08:00:00Z' });
  assert.deepEqual(kinds(one([r], [done], '2026-03-29T11:00:00Z', { lookbackDays: 1 })), []);
});

test('checker heartbeat: fresh is quiet; stale adds checker_stale to the queue, action first', () => {
  const fresh = checkerStatus('2026-03-24T11:00:00Z', 'PT1H', '2026-03-24T11:30:00Z');
  assert.deepEqual(fresh, { last_run_at: '2026-03-24T11:00:00Z', interval: 'PT1H', stale: false });
  const a = assess([resp({ automation: { status: 'NOT_AUTOMATED', fallback_owner: OWNER } })], [], '2026-03-22T12:00:00Z', { lookbackDays: 1 });
  const ok = forwardCalendar(a, 7, fresh);
  assert.deepEqual(ok.checker, fresh); assert.deepEqual(ok.exceptions.map((e) => e.kind), ['not_automated']);
  const stale = checkerStatus('2026-03-22T09:00:00Z', 'PT1H', '2026-03-22T12:00:00Z');
  assert.equal(stale.stale, true); assert.equal(checkerStatus(null, 'PT1H', '2026-03-22T12:00:00Z').stale, true, 'never ran is stale');
  const cal = forwardCalendar(a, 7, stale);
  assert.deepEqual(cal.exceptions.map((e) => [e.kind, e.level]), [['checker_stale', 'action'], ['not_automated', 'info']]);
  assert.equal(forwardCalendar(a, 7).checker, undefined, 'checker is optional');
});

const files = () => { const d = tempDir('commit-'); return { responsibilities: join(d, 'r.json'), occurrences: join(d, 'o.json') }; };
const HANDOFF = { title: 'Read the worker hand-back', owner: OWNER, due_at: '2026-03-24T15:00:00Z', kind: 'handoff', ref: 'worker-7' };

test('registerCommitment creates a valid linked one-off responsibility and occurrence in one call', () => {
  const f = files();
  const { responsibility: r, occurrence: o } = registerCommitment(HANDOFF, f, '2026-03-24T12:00:00Z');
  assert.equal(r.rule.kind, 'one_off'); assert.deepEqual(r.commitment, { kind: 'handoff', ref: 'worker-7' });
  assert.equal(o.responsibility_id, r.id); assert.equal(o.state, 'scheduled'); assert.equal(o.occurrence_id, `${r.id}@2026-03-24`);
  assert.deepEqual(validateResponsibility(r).errors, []); assert.deepEqual(validateOccurrence(o).errors, []);
  const second = registerCommitment({ ...HANDOFF, kind: 'promise', ref: 'worker-8', evidence_expected: 'Deploy check logged' }, f, '2026-03-24T12:00:00Z');
  assert.notEqual(second.responsibility.id, r.id); assert.equal(second.responsibility.acceptance_evidence, 'Deploy check logged');
  const rs = JSON.parse(readFileSync(f.responsibilities, 'utf8')); const os = JSON.parse(readFileSync(f.occurrences, 'utf8'));
  assert.equal(rs.length, 2); assert.equal(os.length, 2);
  assert.deepEqual(kinds(assess(rs, os, '2026-03-24T12:30:00Z').responsibilities[0]), ['not_automated']);
  assert.deepEqual(kinds(assess(rs, os, '2026-03-24T16:00:00Z').responsibilities[0]), ['missed', 'not_automated'], 'an unread hand-back becomes missed');
});

test('registerCommitment refuses invalid records and writes nothing', () => {
  const f = files();
  for (const bad of [{ kind: 'wish' }, { owner: 'the lead' }, { due_at: 'later' }, { ref: undefined }, { title: 'x' }]) {
    assert.throws(() => registerCommitment({ ...HANDOFF, ...bad }, f), (e) => e.errors.length > 0, JSON.stringify(bad));
  }
  assert.equal(existsSync(f.responsibilities), false); assert.equal(existsSync(f.occurrences), false);
});

test('unregisteredWork flags a live worker with no open record and passes a registered one', () => {
  const f = files();
  registerCommitment(HANDOFF, f, '2026-03-24T12:00:00Z');
  const rs = JSON.parse(readFileSync(f.responsibilities, 'utf8')); const os = JSON.parse(readFileSync(f.occurrences, 'utf8'));
  const live = [{ id: 'worker-7', description: 'reconcile stock' }, { id: 'worker-9', description: 'draft reply' }];
  const out = unregisteredWork(live, rs, os);
  assert.deepEqual(out.map((e) => [e.kind, e.level, e.worker_id]), [['dropped_unregistered', 'action', 'worker-9']]);
  const closed = os.map((o) => ({ ...o, state: 'cancelled' }));
  assert.deepEqual(unregisteredWork(live, rs, closed).map((e) => e.worker_id), ['worker-7', 'worker-9'], 'a closed record no longer covers live work');
});

test('CLI commit add writes both records and refuses an invalid kind', () => {
  const f = files(); const cli = new URL('../tools/commit.mjs', import.meta.url).pathname;
  const run = (kind) => spawnSync(process.execPath, [cli, 'add', '--title', 'Answer the lead question', '--owner', AGENT, '--due', '2026-03-25T09:00:00Z', '--kind', kind, '--ref', 'worker-3',
    '--responsibilities', f.responsibilities, '--occurrences', f.occurrences, '--now', '2026-03-24T12:00:00Z'], { encoding: 'utf8' });
  const ok = run('question');
  assert.equal(ok.status, 0, ok.stderr); assert.equal(JSON.parse(ok.stdout).responsibility.commitment.kind, 'question');
  assert.equal(run('hope').status, 1);
  assert.equal(JSON.parse(readFileSync(f.responsibilities, 'utf8')).length, 1);
  assert.equal(spawnSync(process.execPath, [cli]).status, 2);
});

test('blocked needs a named blocker: what, since, unblock action and owner; free-text "waiting" fails', () => {
  const blocker = { what: 'agent:example-reviewer review of PR 12', since: '2026-03-21T09:00:00Z', unblock_action: 'Review and approve PR 12', unblock_owner: 'agent:example-reviewer' };
  assert.deepEqual(validateOccurrence(occ({ state: 'blocked', blocker })).errors, []);
  for (const bad of [{}, { change_reason: 'waiting' }, { blocker: 'waiting' }, { blocker: { what: 'waiting' } },
    { blocker: { ...blocker, unblock_owner: 'someone' } }, { blocker: { ...blocker, since: 'yesterday' } }]) {
    assert.equal(validateOccurrence(occ({ state: 'blocked', ...bad })).valid, false, JSON.stringify(bad));
  }
  const kindsFor = (o) => kinds(one([resp()], [occ(o)], '2026-03-22T12:00:00Z'));
  assert.ok(kindsFor({ state: 'blocked', change_reason: 'waiting' }).includes('unnamed_blocker'));
  assert.ok(!kindsFor({ state: 'blocked', blocker }).includes('unnamed_blocker'));
});

// ---- forward calendar lists open work only
const CAL_RULES = { one_off: { kind: 'one_off', date: '2026-03-30' }, recurring: { kind: 'calendar', rrule: 'FREQ=WEEKLY;BYDAY=MO', dtstart: '2026-01-05' } };
const CAL_ID = 'RR-OPS-001@2026-03-30';
const calOcc = (o) => occ({ occurrence_id: CAL_ID, due_at: '2026-03-30T08:00:00Z', ready_at: '2026-03-29T08:00:00Z', ...o });
const calFor = (rule, os) => forwardCalendar(assess([resp({ rule })], os, '2026-03-24T12:00:00Z', { lookbackDays: 0 }), 14);
const listed = (cal) => cal.items.some((i) => i.occurrence_id === CAL_ID);
for (const [name, rule] of Object.entries(CAL_RULES)) {
  for (const [label, o] of [['cancelled', { state: 'cancelled' }], ['superseded', { state: 'superseded' }], ['completed with evidence', { state: 'completed', evidence: EVIDENCE }]]) {
    test(`forward calendar, ${name}: ${label} is left out`, () => {
      const cal = calFor(rule, [calOcc(o)]);
      assert.equal(listed(cal), false);
      assert.equal(cal.items.some((i) => i.occurrence_id === 'RR-OPS-001@2026-04-06'), name === 'recurring', 'the next occurrence is untouched');
    });
  }
  for (const state of ['scheduled', 'due', 'running', 'blocked', 'awaiting_authority', 'missed', 'unknown']) {
    test(`forward calendar, ${name}: ${state} stays`, () => { assert.equal(listed(calFor(rule, [calOcc({ state })])), true); });
  }
  for (const evidence of [undefined, []]) {
    test(`forward calendar, ${name}: completed with ${evidence ? 'empty' : 'no'} evidence stays, with its exception`, () => {
      const cal = calFor(rule, [calOcc({ state: 'completed', ...(evidence && { evidence }) })]);
      assert.equal(listed(cal), true);
      assert.ok(cal.exceptions.some((e) => e.kind === 'completed_without_evidence' && e.occurrence_id === CAL_ID));
    });
  }
  test(`forward calendar, ${name}: a closed record never hides an open duplicate`, () => {
    const cal = calFor(rule, [calOcc({ state: 'cancelled' }), calOcc({ state: 'scheduled' })]);
    assert.equal(listed(cal), true); assert.ok(cal.exceptions.some((e) => e.kind === 'duplicate'));
  });
  test(`forward calendar, ${name}: leaving an item out keeps its exceptions and the assessment`, () => {
    const a = assess([resp({ rule, protected: true })], [calOcc({ state: 'cancelled' })], '2026-03-24T12:00:00Z', { lookbackDays: 0 });
    const before = structuredClone(a); const cal = forwardCalendar(a, 14);
    assert.ok(cal.exceptions.some((e) => e.kind === 'silent_change' && e.occurrence_id === CAL_ID)); assert.deepEqual(a, before);
  });
}

// ---- occurrences outside the rule's dates
const OFF_ID = 'RR-OPS-001@2026-03-27';
const offOcc = (o) => occ({ occurrence_id: OFF_ID, due_at: '2026-03-27T09:00:00Z', ready_at: '2026-03-26T09:00:00Z', ...o });
const offRun = (rule, os) => { const a = assess([resp({ rule })], os, '2026-03-24T12:00:00Z', { lookbackDays: 0 }); return { row: a.responsibilities[0], cal: forwardCalendar(a, 14) }; };
const hasOff = (cal) => cal.items.filter((i) => i.occurrence_id === OFF_ID).length;
for (const [name, rule] of Object.entries(CAL_RULES)) {
  for (const evidence of [undefined, []]) {
    test(`off-rule, ${name}: completed with ${evidence ? 'empty' : 'no'} evidence is an item with its exception`, () => {
      const { row, cal } = offRun(rule, [offOcc({ state: 'completed', ...(evidence && { evidence }) })]);
      assert.equal(hasOff(cal), 1); assert.equal(cal.items.find((i) => i.occurrence_id === OFF_ID).state, 'completed');
      assert.ok(cal.exceptions.some((e) => e.kind === 'completed_without_evidence' && e.occurrence_id === OFF_ID));
      assert.equal(row.next_due, '2026-03-30T08:00:00.000Z', 'it is not next due');
    });
  }
  for (const [label, o] of [['completed with evidence', { state: 'completed', evidence: EVIDENCE }], ['cancelled', { state: 'cancelled' }], ['superseded', { state: 'superseded' }]]) {
    test(`off-rule, ${name}: ${label} is neither an item nor next due`, () => {
      const { row, cal } = offRun(rule, [offOcc(o)]);
      assert.equal(hasOff(cal), 0); assert.equal(row.upcoming.some((u) => u.occurrence_id === OFF_ID), false); assert.equal(row.next_due, '2026-03-30T08:00:00.000Z');
    });
  }
  test(`off-rule, ${name}: an open item is still listed and next due`, () => {
    const { row, cal } = offRun(rule, [offOcc({ state: 'scheduled' })]);
    assert.equal(hasOff(cal), 1); assert.equal(row.next_due, '2026-03-27T09:00:00Z');
  });
  test(`off-rule, ${name}: a closed record never hides an open duplicate`, () => {
    for (const state of ['cancelled', 'superseded']) assert.equal(hasOff(offRun(rule, [offOcc({ state }), offOcc({ state: 'scheduled' })]).cal), 1, state);
  });
  test(`on-rule, ${name}: superseded is never next due`, () => {
    assert.equal(offRun(rule, [calOcc({ state: 'superseded' })]).row.next_due, name === 'recurring' ? '2026-04-06T08:00:00.000Z' : null);
  });
}

// ---- a calendar never hides open work
const BLANKS = { empty: [], object: [{}], null: [null], 'empty string': [''], spaces: ['  \t\n'], nbsp: [' '], 'zero width': ['​⁠'], braille: ['\u2800'], 'object replacement': ['\ufffc'], 'private use': ['\ue000'], 'lone surrogate': ['\ud800'], dash: ['-'], punctuation: [{ ref: '...' }], 'empty ref': [{ ref: '' }], 'blank ref': [{ ref: ' ​' }], 'ref not text': [{ ref: 7 }],
  number: [1], true: [true], nested: [['x']], 'note only': [{ note: 'done' }], 'not a list': 'done', several: [{}, null, '', { ref: ' ' }] };
const PROOF = { string: ['see PR 12'], 'a single letter': ['x'], 'a single digit': [{ ref: '7' }], 'other scripts': ['\u5b8c', { ref: '\u0663' }], object: EVIDENCE, 'one real entry among blanks': [{}, '', 'see PR 12'] };
for (const [name, rule] of Object.entries(CAL_RULES)) for (const [place, make, id] of [['on-rule', calOcc, CAL_ID], ['off-rule', offOcc, OFF_ID]]) {
  const run = (os) => { const a = assess([resp({ rule })], os, '2026-03-24T12:00:00Z', { lookbackDays: 0 }); const cal = forwardCalendar(a, 14); return { row: a.responsibilities[0], cal, items: cal.items.filter((i) => i.occurrence_id === id), kinds: cal.exceptions.filter((e) => e.occurrence_id === id).map((e) => e.kind) }; };
  for (const [label, evidence] of Object.entries(BLANKS)) test(`${place}, ${name}: evidence ${label} proves nothing`, () => {
    const r = run([make({ state: 'completed', evidence })]);
    assert.equal(r.items.length, 1); assert.deepEqual(r.kinds, ['completed_without_evidence']); assert.equal(r.row.last_verified_completion, null);
  });
  for (const [label, evidence] of Object.entries(PROOF)) test(`${place}, ${name}: evidence ${label} proves completion`, () => {
    const r = run([make({ state: 'completed', evidence })]);
    assert.equal(r.items.length, 0); assert.deepEqual(r.kinds, []); assert.equal(r.row.last_verified_completion.evidence, label.startsWith('one') ? 1 : evidence.length);
  });
  for (const closed of [{ state: 'cancelled' }, { state: 'superseded' }, { state: 'completed', evidence: EVIDENCE }, { state: 'completed' }]) for (const state of ['scheduled', 'due', 'running', 'blocked', 'awaiting_authority', 'unknown']) for (const order of ['closed first', 'open first']) {
    test(`${place}, ${name}: ${closed.state}${closed.evidence ? ' proven' : ''} beside ${state}, ${order}: the id is open`, () => {
      const pair = [make(closed), make({ state })]; const r = run(order === 'open first' ? pair.reverse() : pair);
      const unproven = closed.state === 'completed' && !closed.evidence;
      assert.deepEqual(r.items.map((i) => i.state).sort(), [...(unproven ? ['completed'] : []), state].sort()); assert.ok(r.kinds.includes('duplicate'));
      assert.equal(Date.parse(r.row.next_due), Date.parse(make({}).due_at));
    });
  }
  test(`${place}, ${name}: closed record far outside the window, open duplicate inside it (F1)`, () => {
    for (const due_at of ['2026-01-05T09:00:00Z', '2027-03-27T09:00:00Z']) for (const closed of ['cancelled', 'superseded']) {
      const pair = [make({ state: closed, due_at }), make({ state: 'scheduled' })];
      for (const os of [pair, [...pair].reverse()]) { const r = run(os); assert.equal(r.items.length, 1); assert.equal(r.items[0].state, 'scheduled'); assert.ok(r.kinds.includes('duplicate')); }
    }
  });
  test(`${place}, ${name}: all-closed duplicates stay listed`, () => { assert.equal(run([make({ state: 'cancelled' }), make({ state: 'cancelled' })]).items.length, 1); });
}
test('an overdue open duplicate is missed even when another record is verified', () => {
  const past = (o) => occ({ ...o });
  const a = (os) => kinds(one([resp()], os, '2026-03-24T12:00:00Z', { lookbackDays: 3 }));
  for (const os of [[past({ state: 'completed', evidence: EVIDENCE }), past({})], [past({}), past({ state: 'completed', evidence: EVIDENCE })]]) assert.deepEqual(a(os), ['duplicate', 'missed']);
});
for (const ruleDate of ['2026-04-20', '2026-12-01']) test(`brought forward from ${ruleDate} into the window: listed and next due at the new date (F4)`, () => {
  const rule = { kind: 'one_off', date: ruleDate }; const o = occ({ occurrence_id: `RR-OPS-001@${ruleDate}`, due_at: '2026-03-27T09:00:00Z', ready_at: '2026-03-26T09:00:00Z' });
  const a = assess([resp({ rule })], [o], '2026-03-24T12:00:00Z', { lookbackDays: 0 }); const cal = forwardCalendar(a, 14);
  assert.deepEqual(cal.items.map((i) => [i.due_at, i.ready_at]), [[o.due_at, o.ready_at]]); assert.equal(a.responsibilities[0].next_due, o.due_at);
});
test('moved items sort by their new date, and a move into the past is missed, listed, and not next due', () => {
  const fwd = occ({ occurrence_id: 'RR-OPS-001@2026-04-27', due_at: '2026-03-27T09:00:00Z', ready_at: '2026-03-26T09:00:00Z' });
  const run = (o) => { const a = assess([resp()], [o], '2026-03-24T12:00:00Z', { lookbackDays: 0 }); return { row: a.responsibilities[0], cal: forwardCalendar(a, 14) }; };
  assert.equal(run(fwd).cal.items[0].occurrence_id, 'RR-OPS-001@2026-04-27');
  const late = run({ ...fwd, due_at: '2026-03-24T09:00:00Z', ready_at: '2026-03-23T09:00:00Z' });
  assert.ok(late.cal.items.some((i) => i.occurrence_id === fwd.occurrence_id)); assert.ok(late.cal.exceptions.some((e) => e.kind === 'missed' && e.occurrence_id === fwd.occurrence_id));
  assert.equal(late.row.next_due, '2026-03-30T08:00:00.000Z');
  const bad = run({ ...fwd, occurrence_id: CAL_ID, due_at: 'soon' }); assert.ok(bad.cal.items.some((i) => i.occurrence_id === CAL_ID && i.due_at === '2026-03-30T08:00:00.000Z'));
});
for (const [name, rule] of Object.entries(CAL_RULES)) for (const [place, make, id] of [['on-rule', calOcc, CAL_ID], ['off-rule', offOcc, OFF_ID]]) test(`${place}, ${name}: every open record under a shared id is listed, each at its own date`, () => {
  const at = (d) => ({ due_at: `2026-03-${d}T09:00:00Z`, ready_at: `2026-03-${d - 1}T09:00:00Z` });
  for (const [first, second] of [['blocked', 'scheduled'], ['completed', 'scheduled'], ['scheduled', 'due']]) {
    const cal = calFor(rule, [make({ state: first, ...at(26) }), make({ state: second, ...at(28) })]);
    assert.deepEqual(cal.items.filter((i) => i.occurrence_id === id).map((i) => [i.state, i.due_at, i.ready_at]), [[first, at(26).due_at, at(26).ready_at], [second, at(28).due_at, at(28).ready_at]]);
  }
  const far = calFor(rule, [make({ state: 'completed', evidence: [''], ...at(26) }), make({ state: 'scheduled', due_at: '2026-05-14T09:00:00Z', ready_at: '2026-05-13T09:00:00Z' })]);
  assert.deepEqual(far.items.filter((i) => i.occurrence_id === id).map((i) => i.state), ['completed']);
});
test('a verified past record beside a future open one is not missed', () => {
  const ok = occ({ state: 'completed', evidence: EVIDENCE }); const open = occ({ due_at: '2026-03-27T09:00:00Z', ready_at: '2026-03-26T09:00:00Z' });
  for (const os of [[ok, open], [open, ok]]) assert.deepEqual(kinds(one([resp()], os, '2026-03-24T12:00:00Z', { lookbackDays: 3 })), ['duplicate']);
});
test('an undated open duplicate is listed at the rule date', () => {
  const cal = calFor(CAL_RULES.one_off, [calOcc({ state: 'cancelled' }), calOcc({ state: 'scheduled', due_at: 'soon' })]);
  assert.deepEqual(cal.items.map((i) => [i.state, i.due_at]), [['scheduled', '2026-03-30T08:00:00.000Z']]);
});
test('past superseded record: missed alone, settled beside a verified one', () => {
  const s = occ({ state: 'superseded' }); const v = occ({ state: 'completed', evidence: EVIDENCE }); const k = (os) => kinds(one([resp()], os, '2026-03-24T12:00:00Z', { lookbackDays: 3 }));
  assert.deepEqual(k([s]), ['missed']); assert.deepEqual(k([s, v]), ['duplicate']);
});
test('an overdue off-rule open record is missed, not listed as upcoming', () => {
  const { cal } = offRun(CAL_RULES.one_off, [offOcc({ due_at: '2026-03-23T09:00:00Z', ready_at: '2026-03-22T09:00:00Z' })]);
  assert.equal(hasOff(cal), 0); assert.ok(cal.exceptions.some((e) => e.kind === 'missed' && e.occurrence_id === OFF_ID));
});

// ---- the recorded ready time reaches the reader, and no record vanishes
test('a registered commitment keeps its recorded ready time through assess and forwardCalendar', () => {
  const f = files(); const { occurrence } = registerCommitment({ ...HANDOFF, due_at: '2026-03-30T15:00:00Z' }, f, '2026-03-24T08:00:00Z');
  const run = (os) => forwardCalendar(assess(JSON.parse(readFileSync(f.responsibilities)), os, '2026-03-24T12:00:00Z'), 14).items;
  assert.equal(occurrence.ready_at, '2026-03-24T08:00:00.000Z'); assert.deepEqual(run(JSON.parse(readFileSync(f.occurrences))).map((i) => i.ready_at), [occurrence.ready_at]);
  assert.deepEqual(run([{ ...occurrence, ready_at: 'soon' }]).map((i) => i.ready_at), ['soon'], 'an unreadable ready time is passed on, so the reader can say unknown');
});
test('end to end: records, assess, forwardCalendar, Mission Control idle KPI (set ABOS_MC to its mc folder)', { skip: !process.env.ABOS_MC && 'ABOS_MC not set' }, async () => {
  const mc = (p) => new URL(p, `file://${process.env.ABOS_MC}/`).href; const json = (p) => JSON.parse(readFileSync(join(process.env.ABOS_MC, p)));
  const { buildModel } = await import(mc('tools/model.mjs')); const { applyBndp } = await import(mc('tools/build.mjs')); const now = '2026-01-10T12:00:00Z';
  const kpi = (ready, owner, due_at = '2026-01-15T15:00:00Z') => {
    const f = files(); registerCommitment({ ...HANDOFF, owner, due_at }, f, ready);
    const cal = forwardCalendar(assess(JSON.parse(readFileSync(f.responsibilities)), JSON.parse(readFileSync(f.occurrences)), now), 14);
    const m = applyBndp({ ...buildModel(json('fixtures/snapshot.json'), json('kpis/functions.json'), json('fixtures/directory.json'), now), commitments: cal });
    const v = (id) => m.functions.flatMap((x) => x.kpis).find((k) => k.id === id).value; return [v('bndp_idle'), v('bndp_waiting_person')];
  };
  assert.deepEqual(kpi('2026-01-10T08:00:00Z', AGENT), [1, 0]); assert.deepEqual(kpi('2026-01-10T08:00:00Z', OWNER), [0, 1]); assert.deepEqual(kpi('2026-01-10T11:30:00Z', AGENT), [0, 0]);
  for (const due of ['2026-01-30T15:00:00Z', '2026-05-10T15:00:00Z', '2030-01-10T15:00:00Z', '2026-01-10T10:00:00Z']) { assert.deepEqual(kpi('2026-01-10T08:00:00Z', AGENT, due), [1, 0], due); assert.deepEqual(kpi('2026-01-10T08:00:00Z', OWNER, due), [0, 1], due); }
  assert.deepEqual(kpi('2026-01-12T08:00:00Z', AGENT, '2026-05-10T15:00:00Z'), [0, 0]);
});
const EXC = (rs, os) => forwardCalendar(assess(rs, os, '2026-03-24T12:00:00Z', { lookbackDays: 0 }), 14).exceptions.filter((e) => !['not_automated', 'duplicate'].includes(e.kind)).map((e) => [e.kind, e.level, e.occurrence_id]);
const ONE = resp({ rule: CAL_RULES.one_off });
for (const due_at of ['soon', '', undefined, null]) test(`open record with due_at ${JSON.stringify(due_at)} is an exception, on and off rule`, () => {
  for (const make of [calOcc, offOcc]) { const o = make({ due_at }); assert.deepEqual(EXC([ONE], [o]), [['unreadable_record', 'action', o.occurrence_id]]); }
  assert.deepEqual(EXC([ONE], [offOcc({ due_at, state: 'completed', evidence: EVIDENCE })]), []);
});
for (const bad of [null, 'text', 7, [], {}]) test(`a record that is ${JSON.stringify(bad)} is an exception`, () => { assert.deepEqual(EXC([ONE], [bad]), [['unreadable_record', 'action', null]]); });
for (const occurrence_id of [undefined, '', 7, null]) test(`a record with occurrence_id ${JSON.stringify(occurrence_id)} is an exception`, () => { assert.deepEqual(EXC([ONE], [offOcc({ occurrence_id })]), [['unreadable_record', 'action', null]]); });
test('records under an invalid responsibility, and orphans, are exceptions: open action, closed info', () => {
  const closed = { state: 'completed', evidence: EVIDENCE }; const bad = resp({ rule: CAL_RULES.one_off, timezone: 'Nowhere/City' }); const x = (o) => offOcc({ responsibility_id: 'RR-XYZ-001', occurrence_id: 'RR-XYZ-001@2026-03-27', ...o });
  assert.deepEqual(EXC([bad], [offOcc({})]), [['invalid_responsibility', 'action', null], ['orphan_record', 'action', OFF_ID]]);
  assert.deepEqual(EXC([bad], [offOcc(closed)]), [['invalid_responsibility', 'action', null], ['orphan_record', 'info', OFF_ID]]);
  assert.deepEqual(EXC([ONE], [x({})]), [['orphan_record', 'action', 'RR-XYZ-001@2026-03-27']]); assert.deepEqual(EXC([ONE], [x({ state: 'completed', evidence: [''] })]), [['orphan_record', 'action', 'RR-XYZ-001@2026-03-27']]);
  assert.deepEqual(EXC([ONE], [x(closed)]), [['orphan_record', 'info', 'RR-XYZ-001@2026-03-27']]); assert.deepEqual(EXC([null], []), [['invalid_responsibility', 'action', null]]);
});
test('CLI exits 1 and names an orphan', () => {
  const d = tempDir('orph-'); writeFileSync(join(d, 'r.json'), JSON.stringify([resp({ rule: { kind: 'one_off', date: '2026-12-01' } })])); writeFileSync(join(d, 'o.json'), JSON.stringify([offOcc({ responsibility_id: 'RR-XYZ-001', occurrence_id: 'RR-XYZ-001@2026-03-27' })]));
  const r = spawnSync(process.execPath, [new URL('../tools/schedule.mjs', import.meta.url).pathname, 'assess', join(d, 'r.json'), join(d, 'o.json'), '--now', '2026-03-24T12:00:00Z'], { encoding: 'utf8' });
  assert.equal(r.status, 1); assert.match(r.stdout, /orphan_record RR-XYZ-001@2026-03-27/);
});
test('unregisteredWork uses the same meaning of open: superseded is closed, an unproven completion is open', () => {
  const f = files(); const { responsibility, occurrence } = registerCommitment(HANDOFF, f, '2026-03-24T08:00:00Z'); const n = (o) => unregisteredWork([{ id: 'worker-7' }], [responsibility], [{ ...occurrence, ...o }]).length;
  assert.deepEqual([n({}), n({ state: 'superseded' }), n({ state: 'cancelled' }), n({ state: 'completed', evidence: EVIDENCE }), n({ state: 'completed', evidence: [''] })], [0, 1, 1, 1, 0]);
});

// ---- ready_open: ready work, whatever its due date
const RO = (rs, os, opts) => forwardCalendar(assess(rs, os, '2026-03-24T12:00:00Z', opts), 14).ready_open;
const R0 = '2026-03-24T08:00:00Z'; const far = resp({ rule: { kind: 'one_off', date: '2030-01-07' } });
for (const due_at of ['2026-03-27T09:00:00Z', '2026-04-13T09:00:00Z', '2026-07-22T09:00:00Z', '2030-03-27T09:00:00Z', '2026-03-23T09:00:00Z', '2020-01-01T09:00:00Z', 'soon', null]) test(`ready_open lists ready work due ${due_at}`, () => {
  for (const state of ['scheduled', 'due', 'running', 'blocked', 'awaiting_authority', 'missed', 'unknown']) for (const id of [OFF_ID, 'RR-OPS-001@2030-01-07']) {
    assert.deepEqual(RO([far], [occ({ occurrence_id: id, due_at, ready_at: R0, state })]), [{ occurrence_id: id, responsibility_id: 'RR-OPS-001', title: far.title, acting_owner: OWNER, due_at, ready_at: R0, state }]);
  }
});
test('ready_open: closed work and work not ready yet are out; unproven completions and unreadable ready times are in', () => {
  const n = (o) => RO([far], [offOcc({ ready_at: R0, ...o })]).length;
  assert.deepEqual([n({ state: 'cancelled' }), n({ state: 'superseded' }), n({ state: 'completed', evidence: EVIDENCE }), n({ ready_at: '2026-03-24T12:00:01Z' })], [0, 0, 0, 0]);
  assert.deepEqual([n({ state: 'completed', evidence: [''] }), n({ ready_at: 'soon' }), n({ ready_at: undefined }), n({ ready_at: null }), n({ ready_at: '2026-03-24T12:00:00Z' })], [1, 1, 1, 1, 1]);
});
test('ready_open: every record once, with orphans, invalid responsibilities, missing ids and repeated responsibilities', () => {
  const o = offOcc({ ready_at: R0 }); const owner = (rs, x) => RO(rs, [x]).map((i) => [i.acting_owner, i.occurrence_id]);
  assert.deepEqual(owner([far, far], o), [[OWNER, OFF_ID]]); assert.deepEqual(owner([], o), [[AGENT, OFF_ID]]); assert.deepEqual(owner([{ ...far, timezone: 'Nowhere/City' }], o), [[AGENT, OFF_ID]]);
  assert.deepEqual(owner([far], { ...o, occurrence_id: undefined }), [[OWNER, null]]); assert.equal(RO([far], [o, { ...o }]).length, 2);
  assert.equal(RO([far], [o], { unavailable: [OWNER] })[0].acting_owner, DEPUTY); assert.deepEqual(RO([far], [null, 'x', 7]), []);
});
test('ready_open: rule work with no record yet counts from its rule ready time, any lead, and stops when a record exists', () => {
  const r = resp({ rule: { kind: 'one_off', date: '2026-09-01' }, lead_time: 'P200D' }); const id = 'RR-OPS-001@2026-09-01';
  assert.deepEqual(RO([r], []).map((i) => [i.occurrence_id, i.state]), [[id, 'scheduled']]); assert.deepEqual(RO([resp({ rule: r.rule, lead_time: 'P100D' })], []), []);
  for (const o of [{ state: 'completed', evidence: EVIDENCE }, { state: 'cancelled' }, { ready_at: '2026-08-01T09:00:00Z' }]) assert.deepEqual(RO([r], [occ({ occurrence_id: id, due_at: '2026-09-01T08:00:00Z', ready_at: R0, ...o })]), []);
  assert.equal(RO([resp({ lead_time: 'P8D' })], []).length, 1); assert.equal(RO([r, r], []).length, 1);
});
test('ready_open: an invalid responsibility sharing a valid id is not expanded', () => { assert.deepEqual(RO([far, { id: far.id }, resp({ timezone: 'Nowhere/City', lead_time: 'P8D' })], []), []); });

// ---- conservation: every record and every rule date is accounted for
const ODD = [undefined, null, '', 'Scheduled', 'ready', 'Completed', 7, {}, ['cancelled']];
for (const state of ODD) test(`a record with state ${JSON.stringify(state)} is open, not started, and an exception`, () => {
  for (const [rule, make] of [[CAL_RULES.one_off, calOcc], [CAL_RULES.recurring, calOcc], [CAL_RULES.one_off, offOcc]]) {
    const o = make({ state, ready_at: R0 }); const cal = forwardCalendar(assess([resp({ rule })], [o], '2026-03-24T12:00:00Z', { lookbackDays: 0 }), 14);
    for (const list of [cal.items, cal.ready_open]) assert.deepEqual(list.filter((i) => i.occurrence_id === o.occurrence_id).map((i) => i.state), ['scheduled']);
    assert.ok(cal.exceptions.some((e) => e.kind === 'unreadable_record' && e.level === 'action' && e.occurrence_id === o.occurrence_id));
  }
});
test('a record filed under another responsibility never hides the rule date it names', () => {
  const r = resp({ rule: CAL_RULES.one_off, lead_time: 'P8D' }); const other = resp({ id: 'RR-OPS-002', rule: CAL_RULES.one_off, lead_time: 'PT0S' });
  for (const responsibility_id of ['RR-OPS-002', 'RR-XYZ-009', undefined, null, 7]) for (const o of [{ state: 'scheduled', ready_at: '2026-03-29T08:00:00Z' }, { state: 'cancelled' }, { state: 'completed', evidence: EVIDENCE }]) {
    assert.ok(RO([r, other], [calOcc({ ...o, responsibility_id })]).some((i) => i.occurrence_id === CAL_ID && i.responsibility_id === 'RR-OPS-001'), `${responsibility_id} ${o.state}`);
  }
});
test('an unrecorded one-off rule date stays missed however old it is; month leads need slack; the horizon still bounds upcoming', () => {
  const miss = (kind) => EXC([resp({ rule: kind })], []).map((e) => e[0]);
  assert.deepEqual(miss({ kind: 'one_off', date: '2024-01-08' }), ['missed']);
  const r = resp({ rule: { kind: 'one_off', date: '2026-04-01' }, lead_time: 'P1M2D' }); assert.equal(assess([r], [], '2026-02-27T12:00:00Z', { horizonDays: 1 }).ready_open.length, 1);
  assert.deepEqual(one([ONE], [offOcc({ due_at: '2026-12-01T09:00:00Z', ready_at: '2026-11-30T09:00:00Z' })], '2026-03-24T12:00:00Z').upcoming.map((u) => u.occurrence_id), [CAL_ID]);
});
test('conservation over random data: nothing in, nothing lost', () => {
  let seed = 11; const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return Math.floor(seed / 65536) % n; }; const pick = (a) => a[rnd(a.length)];
  const now = '2026-03-24T12:00:00Z'; const t = Date.parse(now); const H = 36e5; const D = 24 * H; const iso = (ms) => new Date(ms).toISOString();
  const proofs = [undefined, [], [{}], [null], [''], ['-'], ['⠀'], [{ ref: '' }], ['real'], [{ ref: 'r/1' }], ['', 'real']]; const proven = (e) => Array.isArray(e) && e.some((x) => x === 'real' || (x && x.ref === 'r/1'));
  const states = ['scheduled', 'due', 'running', 'blocked', 'awaiting_authority', 'missed', 'unknown', 'completed', 'completed', 'cancelled', 'superseded', ...ODD]; const named = states.slice(0, 11);
  const rules = [{ kind: 'one_off', date: '2026-03-30' }, { kind: 'one_off', date: '2026-12-01' }, { kind: 'one_off', date: '2024-01-08' }, { kind: 'one_off', date: '2030-01-07' }, { kind: 'calendar', rrule: 'FREQ=WEEKLY;BYDAY=MO', dtstart: '2026-01-05' }, { kind: 'business_day', ordinal: 1 }];
  const dates = ['2026-03-23', '2026-03-30', '2026-04-06', '2026-12-01', '2024-01-08', '2030-01-07', '2026-04-01'];
  let rows = 0; let duties = 0;
  for (let i = 0; i < 1500; i++) {
    const rs = Array.from({ length: 1 + rnd(3) }, () => { const rule = pick(rules); return resp({ id: `RR-OPS-00${1 + rnd(3)}`, rule, lead_time: pick(['PT0S', 'P1D', 'P8D', 'P1M2D', ...(rule.kind === 'one_off' ? ['P200D', 'P4Y'] : [])]) }); }); if (rnd(6) === 0) rs.push(pick([null, 7, { id: 'RR-OPS-001' }, resp({ timezone: 'Nowhere/City' })]));
    const os = Array.from({ length: rnd(6) }, (_, n) => { if (rnd(15) === 0) return pick([null, 'x', 7, []]); const due = t + (rnd(4000) - 400) * 6 * H; const state = pick(states); const evidence = pick(proofs);
      return { occurrence_id: pick([undefined, '', 7, ...Array.from({ length: 12 }, () => `RR-OPS-00${1 + rnd(3)}@${pick(dates)}`)]), responsibility_id: pick(['RR-OPS-001', 'RR-OPS-002', 'RR-OPS-003', 'RR-XYZ-009', undefined, 7]), owner: AGENT, state, due_at: pick([iso(due), iso(due), iso(due), 'soon', null]), ready_at: pick([iso(t - (n + 1) * H), iso(t + (n + 1) * D), 'soon', undefined, iso(due)]), last_change_at: now, last_activity_at: now, ...(evidence && { evidence }) }; });
    const a = assess(rs, os, now); const cal = forwardCalendar(a, 14); const excs = cal.exceptions; const why = () => JSON.stringify({ rs, os }); const total = (x) => Object.values(x).reduce((p, c) => p + c, 0);
    assert.equal(total(a.accounted.records), os.length, why());
    // Records: each object is closed, not ready yet, or in ready_open with its own times, once per record.
    const left = [...cal.ready_open]; const take = (f, what) => { const n = left.findIndex(f); assert.ok(n >= 0, `${what} ${why()}`); left.splice(n, 1); };
    let unusable = 0;
    for (const o of os) { rows++;
      const object = o && typeof o === 'object'; const id = object && typeof o.occurrence_id === 'string' && o.occurrence_id ? o.occurrence_id : null; if (!id) unusable++;
      if (!object) continue;
      const closed = o.state === 'cancelled' || o.state === 'superseded' || (o.state === 'completed' && proven(o.evidence));
      const valid = rs.some((r) => r && r.id === o.responsibility_id && validateResponsibility(r).valid);
      if (id && !valid) assert.ok(excs.some((e) => e.kind === 'orphan_record' && e.occurrence_id === id && e.level === (closed ? 'info' : 'action')), why());
      if (id && valid && !named.includes(o.state)) assert.ok(excs.some((e) => e.kind === 'unreadable_record' && e.occurrence_id === id), why());
      if (closed || Date.parse(o.ready_at) > t) continue;
      take((x) => x.occurrence_id === id && x.responsibility_id === (o.responsibility_id ?? null) && x.ready_at === (o.ready_at ?? null) && x.due_at === (o.due_at ?? null) && x.state === (named.includes(o.state) ? o.state : 'scheduled'), `lost record ${JSON.stringify(o)}`);
    }
    assert.equal(excs.filter((e) => e.kind === 'unreadable_record' && e.occurrence_id === null).length, unusable, why());
    // Rule dates: each has a record of its own, is missed, is not ready yet, or is in ready_open.
    const dutySeen = new Set();
    for (const r of rs) if (r && validateResponsibility(r).valid) for (const e of expectedDues(r, r.rule.kind === 'one_off' ? -Infinity : t - 35 * D, t + (r.rule.kind === 'one_off' ? 6 * 366 : 60) * D)) { duties++;
      if (os.some((o) => o && o.responsibility_id === r.id && o.occurrence_id === e.occurrence_id)) continue;
      if (Date.parse(e.due_at) < t) assert.ok(excs.some((x) => x.kind === 'missed' && x.responsibility_id === r.id && x.occurrence_id === e.occurrence_id), `lost overdue date ${e.occurrence_id} ${why()}`);
      else if (Date.parse(e.ready_at) <= t && !dutySeen.has(`${r.id} ${e.occurrence_id}`)) { dutySeen.add(`${r.id} ${e.occurrence_id}`); take((x) => x.occurrence_id === e.occurrence_id && x.responsibility_id === r.id && x.due_at === e.due_at && x.state === 'scheduled', `lost rule date ${e.occurrence_id}`); }
    }
    assert.deepEqual(left, [], `invented work ${why()}`);
  }
  assert.ok(rows > 3000 && duties > 5000, `${rows} records, ${duties} rule dates`);
});
test('accounted: each rule date lands in its own class', () => {
  const n = (rule, os, lead_time = 'P1D') => assess([resp({ rule, lead_time })], os, '2026-03-24T12:00:00Z').accounted.rule_dates; const z = { recorded: 0, missed: 0, ready_open: 0, not_ready: 0 };
  assert.deepEqual(n(CAL_RULES.one_off, [calOcc({})]), { ...z, recorded: 1 }); assert.deepEqual(n(CAL_RULES.one_off, []), { ...z, not_ready: 1 });
  assert.deepEqual(n(CAL_RULES.one_off, [], 'P8D'), { ...z, ready_open: 1 }); assert.deepEqual(n({ kind: 'one_off', date: '2026-03-02' }, []), { ...z, missed: 1 });
});
test('a ready record marked missed with its due date ahead is an exception, once; not ready yet, or settled, is not', () => {
  const k = (o, make = offOcc) => EXC([ONE], [make({ state: 'missed', ready_at: R0, ...o })]).filter((e) => e[0] === 'missed'); const m = (id) => [['missed', 'action', id]];
  assert.deepEqual(k({}), m(OFF_ID)); assert.deepEqual(k({}, calOcc), m(CAL_ID)); assert.deepEqual(k({ due_at: '2030-01-01T09:00:00Z' }), m(OFF_ID)); assert.deepEqual(k({ ready_at: 'soon' }), m(OFF_ID));
  assert.deepEqual(k({ due_at: '2026-03-24T12:00:00Z' }), m(OFF_ID), 'due exactly now'); assert.deepEqual(k({ due_at: '2026-03-23T09:00:00Z' }), m(OFF_ID), 'past due is still reported once');
  assert.deepEqual(k({ ready_at: '2026-03-25T09:00:00Z' }), []); for (const state of ['scheduled', 'due', 'running', 'cancelled', 'superseded']) assert.deepEqual(k({ state }), [], state);
  assert.deepEqual(EXC([ONE], [offOcc({ state: 'missed', ready_at: R0, due_at: 'soon' })]).map((e) => e[0]), ['unreadable_record'], 'already an exception');
});
