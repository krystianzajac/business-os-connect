import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './tmp.mjs';
import { spawnSync } from 'node:child_process';
import { validateRoadmap, checkRoadmap, views, migrateRoadmap } from '../tools/roadmap.mjs';

const OWNER = 'human:example-owner'; const SPONSOR = 'human:example-sponsor';
const NOW = '2026-06-15T09:00:00Z';
const item = (o = {}) => ({
  id: 'RM-OPS-001', title: 'Automate stock reconciliation', function: 'operations', horizon: 'now', status: 'in_progress',
  owner: OWNER, sponsor: SPONSOR, outcome_measure: 'Reconciliation effort halved', strategic_fit: 'Operational efficiency',
  capacity: 'Two days a week, confirmed', cost_assumption: 'Within existing tooling', risk: 'low', confidence: 'high',
  rank: 1, decision: 'DEC-2026-014',
  review_date: '2026-07-01', work_refs: ['https://example.invalid/work/42'], history: [], ...o,
});
const doc = (...items) => ({ business: 'Example Ltd', updated_at: NOW, items: items.length ? items : [item()] });
const droppedRow = (o = {}) => ({ at: '2026-06-02T09:00:00Z', field: 'status', from: 'in_progress', to: 'dropped', by: OWNER, reason: 'No longer needed', ...o });
const OUTSIDE = { external_reason: 'The regulator set the filing date', baseline: { date: '2026-09-30', target: 'Filed' }, forecast: '2026-09-30' };
const kinds = (d, now = NOW) => checkRoadmap(d, now).map((e) => e.kind).sort();

test('clean roadmap is valid with no exceptions', () => {
  assert.deepEqual(validateRoadmap(doc()).errors, []);
  assert.deepEqual(checkRoadmap(doc(), NOW), []);
});

test('schema is strict and enforces conditional requirements', () => {
  for (const bad of [{ id: 'RM-1' }, { token: 'x' }, { horizon: 'soon' }, { owner: 'bob' }, { decision: undefined },
    { status: 'done' }, { status: 'missed' }, { status: 'missed', actual: '2026-06-10' }, { history: [{ at: NOW, field: 'forecast' }] },
    { rank: 0 }, { rank: -1 }, { rank: 1.5 }, { rank: '1' }, ...['', '   ', ' x ', '...', ' Client launch', 'Client launch ', '\t\t\t'].map((external_reason) => ({ ...OUTSIDE, external_reason })), { baseline: {} },
    { baseline: OUTSIDE.baseline }, { forecast: '2026-09-30' }, { next_by: '2026-06-20T09:00:00Z' }]) {
    assert.equal(validateRoadmap(doc(item(bad))).valid, false, JSON.stringify(bad));
  }
  assert.equal(validateRoadmap(doc(item(), item())).valid, false, 'duplicate ids');
  assert.equal(validateRoadmap(doc(item({ horizon: 'later', status: 'proposed', decision: undefined, work_refs: undefined }))).valid, true);
});

test('no deadlines: rank and dates are optional, and a date needs an outside reason', () => {
  for (const ok of [{ rank: undefined }, { rank: 42 }, { next_by: 'none' }, OUTSIDE, { ...OUTSIDE, next_by: '2026-06-20T09:00:00Z' }, { baseline: { target: 'Reconciliation time down 50%' } }, { ...OUTSIDE, external_reason: 'Ustawa o VAT, art. 106' }, { external_reason: 'Client launch', forecast: '2026-09-30' }]) {
    assert.deepEqual(validateRoadmap(doc(item(ok))).errors, [], JSON.stringify(ok));
  }
  assert.deepEqual(checkRoadmap(doc(item({ rank: undefined })), NOW), [], 'an unranked item is not an exception');
  const kindsAll = checkRoadmap(doc(item({ ...OUTSIDE, baseline: { date: '2026-06-01', target: 'x' }, forecast: '2026-10-31' })), NOW).map((e) => e.kind);
  assert.deepEqual(kindsAll, [], 'a passed or slipped date is not judged: no missed_not_recorded, no forecast_slipped');
});

test('now_without_decision and now_without_capacity', () => {
  assert.deepEqual(kinds(doc(item({ decision: undefined }))), ['now_without_decision']);
  assert.deepEqual(kinds(doc(item({ capacity: ' ' }))), ['now_without_capacity']);
});

test('review_overdue only for open items', () => {
  assert.deepEqual(kinds(doc(item({ review_date: '2026-06-01' }))), ['review_overdue']);
  assert.deepEqual(kinds(doc(item({ review_date: '2026-06-01', status: 'dropped', history: [droppedRow()] }))), []);
});

test('a dropped item is closed and is not judged on dates; dropping clears no other problem', () => {
  assert.deepEqual(kinds(doc(item({ status: 'dropped', history: [droppedRow()] }))), []);
  assert.deepEqual(kinds(doc(item({ status: 'dropped', decision: undefined, capacity: ' ', dependencies: ['RM-GONE'], history: [droppedRow(), { at: NOW, field: 'baseline.date', from: 'a', to: 'b' }] }))), ['baseline_changed_without_decision', 'dangling_dependency', 'now_without_capacity', 'now_without_decision']);
});
test('dropped_not_recorded: a dropped item says in its history that it was dropped, and why, whatever its date', () => {
  const of = (history, o = {}) => kinds(doc(item({ status: 'dropped', history, ...o }))); const D = ['dropped_not_recorded'];
  assert.deepEqual(of([droppedRow()]), []); assert.deepEqual(of([]), D); assert.deepEqual(of(undefined), D); for (const h of ['x', 5, {}, [null], ['dropped']]) assert.deepEqual(of(h), ['dropped_not_recorded', 'history_unreadable'], JSON.stringify(h));
  for (const date of ['2026-06-01', '2026-06-15', '2026-12-31']) assert.deepEqual(of([], { ...OUTSIDE, baseline: { date, target: 'x' } }), D, date); assert.deepEqual(of([]), D);
  for (const o of [{ field: 'horizon' }, { field: 'Status' }, { to: 'done' }, { to: 'Dropped' }, { to: undefined }, { to: ['dropped'] }, { reason: undefined }, { reason: '' }, { reason: '   ' }, { reason: 5 }]) assert.deepEqual(of([droppedRow(o)]), D, JSON.stringify(o));
  // Only the newest row about the status counts: an old drop, reopened since, doesn't cover a new one.
  const again = { at: '2026-06-05T09:00:00Z', from: 'dropped', to: 'in_progress', reason: 'Needed after all' }; assert.deepEqual(of([droppedRow(), droppedRow(again)]), D); assert.deepEqual(of([droppedRow(again), droppedRow()]), D, 'whatever the order of the rows'); assert.deepEqual(of([droppedRow(), droppedRow(again), droppedRow({ at: '2026-06-06T09:00:00Z' })]), []); assert.deepEqual(of([droppedRow(), droppedRow({ ...again, at: '2026-06-02T09:00:00Z' })]), D, 'at the same time the later row counts'); assert.deepEqual(of([droppedRow({ at: '2026-06-02T09:00:00+02:00' }), droppedRow({ ...again, at: '2026-06-02T08:00:00Z' })]), D, 'times are compared as times'); for (const at of [undefined, 'x', 5]) assert.deepEqual(of([droppedRow({ at })]), D, String(at));
  for (const at of [undefined, 'x', 5, '']) assert.deepEqual(of([droppedRow(), droppedRow({ ...again, at })]), D, `a reopening with no readable time: ${at}`);
  for (const at of [undefined, 'x', 5, '']) assert.deepEqual(of([droppedRow({ ...again, at }), droppedRow()]), D, `the same, placed before a good drop: ${at}`);
  assert.deepEqual(of([droppedRow(), { at: '2026-06-09T09:00:00Z', field: 'owner', from: 'a', to: 'b', by: OWNER, reason: 'Moved' }]), []);
  for (const status of ['proposed', 'approved', 'in_progress', 'done']) assert.ok(!kinds(doc(item({ status, history: [] }))).includes('dropped_not_recorded'), status);
  const [e] = checkRoadmap(doc(item({ status: 'dropped' })), NOW); assert.equal(e.level, 'action'); assert.equal(e.id, 'RM-OPS-001');
});
test('history_unreadable: a history that is there and is not a list of rows is an action, whatever the status, and is never skipped in silence', () => {
  const of = (history, o = {}) => kinds(doc(item({ history, ...o }))).filter((k) => k === 'history_unreadable');
  for (const status of ['proposed', 'approved', 'in_progress', 'done', 'dropped']) for (const h of ['x', '', 5, 0, true, false, null, {}, { 0: droppedRow(), length: 1 }, [null], ['dropped'], [[]], [5], [droppedRow(), null], [null, droppedRow()]]) assert.deepEqual(of(h, { status }), ['history_unreadable'], `${status} ${JSON.stringify(h)}`);
  for (const h of [undefined, [], [droppedRow()], [{}]]) assert.deepEqual(of(h), [], JSON.stringify(h));
  // What can be read is still judged: a good row beside a bad one hides nothing.
  assert.deepEqual(kinds(doc(item({ history: [null, { at: NOW, field: 'baseline.date', from: 'a', to: 'b' }] }))), ['baseline_changed_without_decision', 'history_unreadable']);
  const [e] = checkRoadmap(doc(item({ history: 'x' })), NOW); assert.equal(e.level, 'action'); assert.equal(e.id, 'RM-OPS-001'); assert.doesNotThrow(() => views(doc(item({ history: 'x' }))));
});
test('baseline_changed_without_decision', () => {
  const h = (decision) => [{ at: NOW, field: 'baseline.date', from: '2026-08-31', to: '2026-09-30', by: OWNER, reason: 'Supplier delay', decision }];
  assert.deepEqual(kinds(doc(item({ history: h(undefined) }))), ['baseline_changed_without_decision']);
  assert.deepEqual(kinds(doc(item({ history: h('DEC-2026-020') }))), []);
  assert.deepEqual(kinds(doc(item({ history: [{ at: NOW, field: 'forecast', from: 'a', to: 'b', by: OWNER, reason: 'Re-estimate' }] }))), []);
});

test('dangling_dependency', () => {
  assert.deepEqual(kinds(doc(item({ dependencies: ['RM-FIN-009'] }))), ['dangling_dependency']);
  assert.deepEqual(kinds(doc(item({ dependencies: ['RM-FIN-009'] }), item({ id: 'RM-FIN-009', horizon: 'next', status: 'approved', decision: undefined }))), []);
});

test('done_without_actual and no_work_refs_for_in_progress', () => {
  assert.deepEqual(kinds(doc(item({ status: 'done' }))), ['done_without_actual']);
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
test('views carry the rank and pass on no dates', () => {
  const [x] = views(doc(item({ ...OUTSIDE, rank: 3 }))).operations.now; assert.equal(x.rank, 3);
  for (const k of ['baseline', 'forecast']) assert.ok(!(k in x), k);
  assert.ok(!('rank' in views(doc(item({ rank: undefined }))).operations.now[0]));
});

test('migrate: missed becomes in_progress with history, dates go unless an outside reason holds them, open items get ranks', () => {
  const old = doc(
    item({ id: 'RM-OPS-001', status: 'proposed', horizon: 'later', rank: undefined, baseline: { date: '2026-06-01', target: 'x' }, forecast: '2026-06-03', next_by: '2026-06-02T09:00:00Z' }),
    item({ id: 'RM-OPS-002', status: 'missed', rank: undefined, actual: '2026-06-10', baseline: { date: '2026-06-01', target: 'Stock errors under 1%' } }),
    item({ id: 'RM-OPS-003', status: 'approved', rank: undefined, next_by: 'none' }),
    item({ id: 'RM-OPS-004', status: 'done', rank: undefined, actual: '2026-06-01', baseline: { date: '2026-06-01', target: 'x' } }),
    item({ id: 'RM-OPS-005', status: 'in_progress', rank: undefined, ...OUTSIDE, next_by: '2026-06-20T09:00:00Z' }));
  const before = structuredClone(old);
  const { doc: m, changes } = migrateRoadmap(old, { by: 'agent:example-worker', at: NOW });
  assert.deepEqual(old, before, 'the input is untouched');
  assert.deepEqual(validateRoadmap(m).errors, []);
  const by = Object.fromEntries(m.items.map((i) => [i.id, i]));
  assert.deepEqual(m.items.map((i) => [i.id, i.rank]), [['RM-OPS-001', 4], ['RM-OPS-002', 2], ['RM-OPS-003', 3], ['RM-OPS-004', undefined], ['RM-OPS-005', 1]], 'a formerly missed item is never ranked first');
  assert.equal(by['RM-OPS-002'].status, 'in_progress'); assert.deepEqual(by['RM-OPS-002'].history.at(-1), { at: NOW, field: 'status', from: 'missed', to: 'in_progress', by: 'agent:example-worker', reason: 'No deadlines: missed is retired, the item stays in the backlog' });
  for (const id of ['RM-OPS-001', 'RM-OPS-002', 'RM-OPS-004']) { assert.ok(!('date' in by[id].baseline) && !('forecast' in by[id]), id); }
  assert.deepEqual(by['RM-OPS-002'].baseline, { target: 'Stock errors under 1%' }, 'the approved target stays, with no date'); assert.equal(old.items[1].baseline.target, 'Stock errors under 1%');
  assert.ok(changes.some((c) => c.id === 'RM-OPS-002' && c.change === 'baseline date removed, target kept' && c.was === '2026-06-01'));
  assert.equal(by['RM-OPS-001'].next_by, 'none'); assert.equal(by['RM-OPS-003'].next_by, 'none');
  assert.deepEqual([by['RM-OPS-005'].baseline, by['RM-OPS-005'].forecast, by['RM-OPS-005'].next_by], [OUTSIDE.baseline, OUTSIDE.forecast, '2026-06-20T09:00:00Z'], 'an outside date stays');
  assert.equal(by['RM-OPS-004'].actual, '2026-06-01', 'what happened stays');
  assert.equal(m.updated_at, NOW); assert.ok(changes.some((c) => c.id === 'RM-OPS-002' && c.change === 'missed -> in_progress'));
  const again = migrateRoadmap(m, { by: 'agent:example-worker', at: NOW }); assert.deepEqual(again.changes, [], 'running it twice changes nothing'); assert.deepEqual(again.doc, m);
  assert.deepEqual(migrateRoadmap(doc(item({ id: 'RM-OPS-001', rank: 7 }), item({ id: 'RM-OPS-002', rank: undefined })), { by: 'agent:example-worker', at: NOW }).doc.items.map((i) => i.rank), [7, 8], 'existing ranks stay; new ones follow');
  for (const by of [undefined, '', 'bob', 'agent:']) assert.throws(() => migrateRoadmap(doc(), { by }), /principal/, String(by));
});

test('CLI exits 1 on action exceptions and 0 when clean', () => {
  const dir = tempDir('rm-');
  const run = (d) => { const f = join(dir, 'r.json'); writeFileSync(f, JSON.stringify(d)); return spawnSync('node', ['tools/roadmap.mjs', 'check', f, '--now', NOW, '--json'], { encoding: 'utf8' }); };
  assert.equal(run(doc()).status, 0);
  assert.equal(run(doc(item({ ...OUTSIDE, forecast: '2026-10-31' }))).status, 0);
  assert.equal(run(doc(item({ forecast: '2026-10-31' }))).status, 1, 'a date with no outside reason is invalid');
  const bad = run(doc(item({ work_refs: [] })));
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).exceptions[0].kind, 'no_work_refs_for_in_progress');
  const f = join(dir, 'old.json'); writeFileSync(f, JSON.stringify(doc(item({ status: 'missed', actual: '2026-06-10', rank: undefined, forecast: '2026-06-01' }))));
  const m = spawnSync('node', ['tools/roadmap.mjs', 'migrate', f, '--by', 'agent:example-worker', '--now', NOW], { encoding: 'utf8' });
  assert.equal(m.status, 0, m.stderr); assert.equal(JSON.parse(m.stdout).items[0].status, 'in_progress'); assert.match(m.stderr, /missed -> in_progress/);
  assert.equal(JSON.parse(readFileSync(f, 'utf8')).items[0].status, 'missed', 'migrate writes no file');
});

test('owner may also be the sponsor (common in small businesses)', () => {
  const r = validateRoadmap({ ...doc(), items: [item({ sponsor: OWNER })] });
  assert.equal(r.valid, true, JSON.stringify(r.errors));
});
