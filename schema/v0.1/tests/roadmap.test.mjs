import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './tmp.mjs';
import { spawnSync } from 'node:child_process';
import { validateRoadmap, checkRoadmap, views } from '../tools/roadmap.mjs';

const OWNER = 'human:example-owner'; const SPONSOR = 'human:example-sponsor';
const NOW = '2026-06-15T09:00:00Z';
const item = (o = {}) => ({
  id: 'RM-OPS-001', title: 'Automate stock reconciliation', function: 'operations', horizon: 'now', status: 'in_progress',
  owner: OWNER, sponsor: SPONSOR, outcome_measure: 'Reconciliation effort halved', strategic_fit: 'Operational efficiency',
  capacity: 'Two days a week, confirmed', cost_assumption: 'Within existing tooling', risk: 'low', confidence: 'high',
  baseline: { date: '2026-09-30', target: 'Live in production' }, forecast: '2026-09-30', decision: 'DEC-2026-014',
  review_date: '2026-07-01', work_refs: ['https://example.invalid/work/42'], history: [], ...o,
});
const doc = (...items) => ({ business: 'Example Ltd', updated_at: NOW, items: items.length ? items : [item()] });
const droppedRow = (o = {}) => ({ at: '2026-06-02T09:00:00Z', field: 'status', from: 'in_progress', to: 'dropped', by: OWNER, reason: 'No longer needed', ...o });
const kinds = (d, now = NOW) => checkRoadmap(d, now).map((e) => e.kind).sort();

test('clean roadmap is valid with no exceptions', () => {
  assert.deepEqual(validateRoadmap(doc()).errors, []);
  assert.deepEqual(checkRoadmap(doc(), NOW), []);
});

test('schema is strict and enforces conditional requirements', () => {
  for (const bad of [{ id: 'RM-1' }, { token: 'x' }, { horizon: 'soon' }, { owner: 'bob' }, { baseline: undefined }, { decision: undefined },
    { status: 'done' }, { status: 'missed' }, { history: [{ at: NOW, field: 'forecast' }] }]) {
    assert.equal(validateRoadmap(doc(item(bad))).valid, false, JSON.stringify(bad));
  }
  assert.equal(validateRoadmap(doc(item(), item())).valid, false, 'duplicate ids');
  assert.equal(validateRoadmap(doc(item({ horizon: 'later', status: 'proposed', baseline: undefined, decision: undefined, work_refs: undefined }))).valid, true);
});

test('now_without_decision and now_without_capacity', () => {
  assert.deepEqual(kinds(doc(item({ decision: undefined }))), ['now_without_decision']);
  assert.deepEqual(kinds(doc(item({ capacity: ' ' }))), ['now_without_capacity']);
});

test('review_overdue only for open items', () => {
  assert.deepEqual(kinds(doc(item({ review_date: '2026-06-01' }))), ['review_overdue']);
  assert.deepEqual(kinds(doc(item({ review_date: '2026-06-01', status: 'dropped', history: [droppedRow()] }))), []);
});

test('forecast_slipped is a note, not an action', () => {
  const e = checkRoadmap(doc(item({ forecast: '2026-10-31' })), NOW);
  assert.deepEqual(e.map((x) => [x.kind, x.level]), [['forecast_slipped', 'note']]);
});

test('missed_not_recorded: a dropped item is closed and is not judged; dropping clears no other problem', () => {
  const past = (o) => doc(item({ baseline: { date: '2026-06-01', target: 'x' }, forecast: undefined, ...o }));
  assert.deepEqual(kinds(past({ status: 'dropped', history: [droppedRow()] })), []);
  for (const status of ['proposed', 'approved', 'in_progress', 'Dropped', 'dropped ', undefined, null, ['dropped']]) assert.ok(kinds(past({ status })).includes('missed_not_recorded'), String(status));
  assert.deepEqual(kinds(past({ status: 'dropped', decision: undefined, capacity: ' ', dependencies: ['RM-GONE'], history: [droppedRow(), { at: NOW, field: 'baseline.date', from: 'a', to: 'b' }] })), ['baseline_changed_without_decision', 'dangling_dependency', 'now_without_capacity', 'now_without_decision']);
});
test('the baseline day itself is not missed yet', () => { for (const [date, n] of [['2026-06-15', 0], ['2026-06-14', 1]]) assert.equal(kinds(doc(item({ baseline: { date, target: 'x' }, forecast: undefined }))).length, n, date); });
test('dropped_not_recorded: a dropped item says in its history that it was dropped, and why, whatever its date', () => {
  const of = (history, o = {}) => kinds(doc(item({ status: 'dropped', history, ...o }))); const D = ['dropped_not_recorded'];
  assert.deepEqual(of([droppedRow()]), []); assert.deepEqual(of([]), D); assert.deepEqual(of(undefined), D); for (const h of ['x', 5, {}, [null], ['dropped']]) assert.deepEqual(of(h), ['dropped_not_recorded', 'history_unreadable'], JSON.stringify(h));
  for (const date of ['2026-06-01', '2026-06-15', '2026-12-31']) assert.deepEqual(of([], { baseline: { date, target: 'x' }, forecast: undefined }), D, date); assert.deepEqual(of([], { baseline: undefined, forecast: undefined }), D);
  for (const o of [{ field: 'horizon' }, { field: 'Status' }, { to: 'done' }, { to: 'Dropped' }, { to: undefined }, { to: ['dropped'] }, { reason: undefined }, { reason: '' }, { reason: '   ' }, { reason: 5 }]) assert.deepEqual(of([droppedRow(o)]), D, JSON.stringify(o));
  // Only the newest row about the status counts: an old drop, reopened since, doesn't cover a new one.
  const again = { at: '2026-06-05T09:00:00Z', from: 'dropped', to: 'in_progress', reason: 'Needed after all' }; assert.deepEqual(of([droppedRow(), droppedRow(again)]), D); assert.deepEqual(of([droppedRow(again), droppedRow()]), D, 'whatever the order of the rows'); assert.deepEqual(of([droppedRow(), droppedRow(again), droppedRow({ at: '2026-06-06T09:00:00Z' })]), []); assert.deepEqual(of([droppedRow(), droppedRow({ ...again, at: '2026-06-02T09:00:00Z' })]), D, 'at the same time the later row counts'); assert.deepEqual(of([droppedRow({ at: '2026-06-02T09:00:00+02:00' }), droppedRow({ ...again, at: '2026-06-02T08:00:00Z' })]), D, 'times are compared as times'); for (const at of [undefined, 'x', 5]) assert.deepEqual(of([droppedRow({ at })]), D, String(at));
  for (const at of [undefined, 'x', 5, '']) assert.deepEqual(of([droppedRow(), droppedRow({ ...again, at })]), D, `a reopening with no readable time: ${at}`);
  for (const at of [undefined, 'x', 5, '']) assert.deepEqual(of([droppedRow({ ...again, at }), droppedRow()]), D, `the same, placed before a good drop: ${at}`);
  assert.deepEqual(of([droppedRow(), { at: '2026-06-09T09:00:00Z', field: 'owner', from: 'a', to: 'b', by: OWNER, reason: 'Moved' }]), []);
  for (const status of ['proposed', 'approved', 'in_progress', 'done', 'missed']) assert.ok(!kinds(doc(item({ status, history: [] }))).includes('dropped_not_recorded'), status);
  const [e] = checkRoadmap(doc(item({ status: 'dropped' })), NOW); assert.equal(e.level, 'action'); assert.equal(e.id, 'RM-OPS-001');
});
test('history_unreadable: a history that is there and is not a list of rows is an action, whatever the status, and is never skipped in silence', () => {
  const of = (history, o = {}) => kinds(doc(item({ history, ...o }))).filter((k) => k === 'history_unreadable');
  for (const status of ['proposed', 'approved', 'in_progress', 'done', 'missed', 'dropped']) for (const h of ['x', '', 5, 0, true, false, null, {}, { 0: droppedRow(), length: 1 }, [null], ['dropped'], [[]], [5], [droppedRow(), null], [null, droppedRow()]]) assert.deepEqual(of(h, { status }), ['history_unreadable'], `${status} ${JSON.stringify(h)}`);
  for (const h of [undefined, [], [droppedRow()], [{}]]) assert.deepEqual(of(h), [], JSON.stringify(h));
  // What can be read is still judged: a good row beside a bad one hides nothing.
  assert.deepEqual(kinds(doc(item({ history: [null, { at: NOW, field: 'baseline.date', from: 'a', to: 'b' }] }))), ['baseline_changed_without_decision', 'history_unreadable']);
  const [e] = checkRoadmap(doc(item({ history: 'x' })), NOW); assert.equal(e.level, 'action'); assert.equal(e.id, 'RM-OPS-001'); assert.doesNotThrow(() => views(doc(item({ history: 'x' }))));
});
test('missed_not_recorded, but not once recorded as missed or done', () => {
  assert.deepEqual(kinds(doc(item({ baseline: { date: '2026-06-01', target: 'x' }, forecast: undefined }))), ['missed_not_recorded']);
  assert.deepEqual(kinds(doc(item({ baseline: { date: '2026-06-01', target: 'x' }, forecast: undefined, status: 'missed', actual: '2026-06-10' }))), []);
  assert.deepEqual(kinds(doc(item({ baseline: { date: '2026-06-01', target: 'x' }, forecast: undefined, status: 'done', actual: '2026-05-30' }))), []);
});

test('baseline_changed_without_decision', () => {
  const h = (decision) => [{ at: NOW, field: 'baseline.date', from: '2026-08-31', to: '2026-09-30', by: OWNER, reason: 'Supplier delay', decision }];
  assert.deepEqual(kinds(doc(item({ history: h(undefined) }))), ['baseline_changed_without_decision']);
  assert.deepEqual(kinds(doc(item({ history: h('DEC-2026-020') }))), []);
  assert.deepEqual(kinds(doc(item({ history: [{ at: NOW, field: 'forecast', from: 'a', to: 'b', by: OWNER, reason: 'Re-estimate' }] }))), []);
});

test('dangling_dependency', () => {
  assert.deepEqual(kinds(doc(item({ dependencies: ['RM-FIN-009'] }))), ['dangling_dependency']);
  assert.deepEqual(kinds(doc(item({ dependencies: ['RM-FIN-009'] }), item({ id: 'RM-FIN-009', horizon: 'next', status: 'approved', baseline: undefined, decision: undefined }))), []);
});

test('done_without_actual and no_work_refs_for_in_progress', () => {
  assert.deepEqual(kinds(doc(item({ status: 'done', baseline: { date: '2026-06-01', target: 'x' }, forecast: undefined }))), ['done_without_actual']);
  assert.deepEqual(kinds(doc(item({ work_refs: [] }))), ['no_work_refs_for_in_progress']);
});

test('views pass on what an item continues: work_refs entries of exactly the form continues:ID, and nothing else', () => {
  const of = (work_refs) => Object.values(views(doc(item({ work_refs }))))[0].now[0].continues;
  assert.deepEqual(of(['https://example.invalid/work/42', 'continues:RM-OPS-002']), ['RM-OPS-002']); assert.deepEqual(of(['continues:RM-OPS-002', 'continues:RM-FIN-010']), ['RM-OPS-002', 'RM-FIN-010']);
  for (const x of ['Continues:RM-OPS-002', 'continues: RM-OPS-002', 'continues:RM-OPS-002 ', ' continues:RM-OPS-002', 'continues:RM-OPS-0021', 'continues:RM-OPS-02', 'continues:rm-ops-002', 'continues:RM-O-002', 'continues:', 'it continues:RM-OPS-002', 'continues:RM-OPS-002\n', 'continues:RM-OPS-002\nx', 'RM-OPS-002', ['continues:RM-OPS-002'], { toString: () => 'continues:RM-OPS-002' }, 5, null]) assert.equal(of([x]), undefined, JSON.stringify(x));
  for (const w of [undefined, null, [], 'continues:RM-OPS-002', { 0: 'continues:RM-OPS-002', length: 1 }, 5]) assert.equal(of(w), undefined, JSON.stringify(w));
  assert.equal(of(['continues:RM-OPS-001']), undefined, 'not itself'); assert.ok(!('work_refs' in Object.values(views(doc(item({ work_refs: ['continues:RM-OPS-002'] }))))[0].now[0]), 'the rest of work_refs stays where it is');
  assert.deepEqual(validateRoadmap(doc(item({ work_refs: ['continues:RM-OPS-002'] }))).errors, []);
});
test('views group by function and horizon and omit dropped items', () => {
  const v = views(doc(item(), item({ id: 'RM-FIN-001', function: 'finance', horizon: 'later', status: 'proposed' }), item({ id: 'RM-OPS-002', status: 'dropped' })));
  assert.deepEqual(v.operations.now.map((i) => i.id), ['RM-OPS-001']);
  assert.deepEqual(v.finance.later.map((i) => i.id), ['RM-FIN-001']);
  assert.equal(v.operations.next.length, 0);
});

test('CLI exits 1 on action exceptions and 0 when clean', () => {
  const dir = tempDir('rm-');
  const run = (d) => { const f = join(dir, 'r.json'); writeFileSync(f, JSON.stringify(d)); return spawnSync('node', ['tools/roadmap.mjs', 'check', f, '--now', NOW, '--json'], { encoding: 'utf8' }); };
  assert.equal(run(doc()).status, 0);
  assert.equal(run(doc(item({ forecast: '2026-10-31' }))).status, 0);
  const bad = run(doc(item({ work_refs: [] })));
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).exceptions[0].kind, 'no_work_refs_for_in_progress');
});

test('owner may also be the sponsor (common in small businesses)', () => {
  const r = validateRoadmap({ ...doc(), items: [item({ sponsor: OWNER })] });
  assert.equal(r.valid, true, JSON.stringify(r.errors));
});
