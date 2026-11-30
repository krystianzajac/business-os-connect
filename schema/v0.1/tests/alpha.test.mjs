import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './tmp.mjs';
import { spawnSync } from 'node:child_process';
import { handle, project, STATUS } from '../tools/alpha.mjs';

const fx = new URL('../fixtures/alpha/', import.meta.url).pathname;
const snapshot = JSON.parse(readFileSync(join(fx, 'snapshot.json'), 'utf8'));
const directory = JSON.parse(readFileSync(join(fx, 'directory.json'), 'utf8'));
const NOW = '2026-01-10T12:00:00Z';
const run = (snap = snapshot, state = { first_seen: {} }, now = NOW) => {
  const rows = handle(snap, { directory, state, now, maxAgeHours: 24, maxSourceAgeMinutes: 30 });
  return { rows, state, md: project(rows, { snapshot: snap, now, maxSourceAgeMinutes: 30 }) };
};
const byComment = (rows) => rows.map((r) => `${r.comment_id}:${r.status}`);

test('fixture: exactly one verified row; every denied case is an exception with its expected status', () => {
  const { rows } = run();
  assert.deepEqual(byComment(rows), [
    `5:${STATUS.STALE}`, `1:${STATUS.VERIFIED}`, `1:${STATUS.DUPLICATE}`, `2:${STATUS.UNAUTHENTICATED}`,
    `3:${STATUS.SHARED_TRANSPORT}`, `4:${STATUS.DUPLICATE}`, `6:${STATUS.UNKNOWN_PRINCIPAL}`,
    `7:${STATUS.NO_ENVELOPE}`, `8:${STATUS.INVALID}`, `9:${STATUS.MISSING_METADATA}`,
  ]);
});

test('same source record re-delivered with a later updated_at: one acceptance, no freshness refresh', () => {
  const { rows, state } = run();
  assert.equal(rows.filter((r) => r.status === STATUS.VERIFIED).length, 1);
  assert.equal(state.first_seen['agent:example-engineer|EX-ENG-100'].comment_id, 1);
  assert.equal(state.first_seen['agent:example-engineer|EX-ENG-100'].first_seen_at, NOW);
  const later = run(snapshot, state, '2026-01-10T12:30:00Z');
  assert.equal(later.rows.filter((r) => r.status === STATUS.VERIFIED).length, 0, 'replay against persisted state yields nothing new');
  assert.equal(state.first_seen['agent:example-engineer|EX-ENG-100'].first_seen_at, NOW, 'first-seen time is never refreshed');
});

test('projection: status and source link only, never message bodies', () => {
  const { md } = run();
  assert.equal(md.includes('PRIVATE-BODY-CANARY'), false);
  assert.equal(md.includes('Human summary'), false);
});

test('fixture output is labelled replay, never live', () => {
  const { md } = run();
  assert.match(md, /FIXTURE \/ REPLAY/); assert.match(md, /EX-ENG-100 \(replay\)/); assert.doesNotMatch(md, /Mode: \*\*LIVE/);
  const live = run({ ...snapshot, mode: 'live' }).md;
  assert.match(live, /Mode: \*\*LIVE\*\*/); assert.doesNotMatch(live, /\(replay\)/);
});

test('stale or unreadable source never shows a green row', () => {
  const stale = run({ ...snapshot, observed_at: '2026-01-10T10:00:00Z' }).md;
  assert.match(stale, /SOURCE STALE OR UNREADABLE/); assert.match(stale, /Verified: 0\./); assert.match(stale, /SOURCE_STALE/);
  const unreadable = run({ observed_at: null, records: [] }).md;
  assert.match(unreadable, /SOURCE STALE OR UNREADABLE/); assert.match(unreadable, /Verified: 0\./);
});

test('shared transport is never attributable, even when the claimed sender maps to it', () => {
  const { rows } = run();
  const r = rows.find((x) => x.comment_id === 3);
  assert.equal(r.status, STATUS.SHARED_TRANSPORT);
});

test('single entry point: CLI run is reproducible and a read failure exits non-zero with nothing verified', () => {
  const dir = tempDir('alpha-');
  const tool = new URL('../tools/alpha.mjs', import.meta.url).pathname;
  const args = (input, out, state) => [tool, '--input', input, '--directory', join(fx, 'directory.json'), '--state', state, '--now', NOW, '--out', out];
  const a = spawnSync(process.execPath, args(join(fx, 'snapshot.json'), join(dir, 'a.md'), join(dir, 'sa.json')), { encoding: 'utf8' });
  const b = spawnSync(process.execPath, args(join(fx, 'snapshot.json'), join(dir, 'b.md'), join(dir, 'sb.json')), { encoding: 'utf8' });
  assert.equal(a.status, 0); assert.equal(readFileSync(join(dir, 'a.md'), 'utf8'), readFileSync(join(dir, 'b.md'), 'utf8'));
  const bad = spawnSync(process.execPath, args(join(dir, 'missing.json'), join(dir, 'c.md'), join(dir, 'sc.json')), { encoding: 'utf8' });
  assert.equal(bad.status, 2); assert.match(readFileSync(join(dir, 'c.md'), 'utf8'), /Verified: 0\./);
  assert.ok(existsSync(join(dir, 'sa.json')));
});

test('a stale read accepts nothing and leaves first-seen state unchanged; the next fresh read accepts once', () => {
  const state = { first_seen: {} };
  const staleRun = run({ ...snapshot, observed_at: '2026-01-10T10:00:00Z' }, state);
  assert.equal(staleRun.rows.filter((r) => r.status === STATUS.VERIFIED).length, 0);
  assert.ok(staleRun.rows.some((r) => r.status === STATUS.SOURCE_STALE));
  assert.deepEqual(state.first_seen, {}, 'stale read must not mutate durable state');
  const fresh = run(snapshot, state);
  assert.equal(fresh.rows.filter((r) => r.status === STATUS.VERIFIED).length, 1);
  assert.equal(state.first_seen['agent:example-engineer|EX-ENG-100'].first_seen_at, NOW);
});

test('CLI JSON summary and Markdown agree for a stale source', () => {
  const dir = tempDir('alpha-stale-');
  const stalePath = join(dir, 'stale.json');
  writeFileSync(stalePath, JSON.stringify({ ...snapshot, observed_at: '2026-01-10T10:00:00Z' }));
  const tool = new URL('../tools/alpha.mjs', import.meta.url).pathname;
  const r = spawnSync(process.execPath, [tool, '--input', stalePath, '--directory', join(fx, 'directory.json'), '--state', join(dir, 's.json'), '--now', NOW, '--out', join(dir, 'o.md')], { encoding: 'utf8' });
  const counts = JSON.parse(r.stdout).counts;
  assert.equal(counts.VERIFIED, undefined); assert.ok(counts.SOURCE_STALE >= 1, "positive control and its replays are refused, not accepted");
  assert.match(readFileSync(join(dir, 'o.md'), 'utf8'), /Verified: 0\./);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 's.json'), 'utf8')).first_seen, {});
});

test('first-seen is scoped to the authenticated producer; same ID from another producer is not a duplicate', () => {
  const dir2 = { principals: { ...directory.principals, 'agent:other-producer': [{ login: 'other-bot', user_id: 5005 }] } };
  const base = snapshot.records[0];
  const mine = { ...base, id: 101 };
  const theirs = { ...base, id: 102, user: { login: 'other-bot', id: 5005 },
    body: base.body.replace('"from":"agent:example-engineer"', '"from":"agent:other-producer"').replace(/"from": "agent:example-engineer"/, '"from": "agent:other-producer"') };
  const state = { first_seen: {} };
  const rows = handle({ ...snapshot, records: [mine, theirs, { ...mine, id: 103 }] }, { directory: dir2, state, now: NOW, maxAgeHours: 24, maxSourceAgeMinutes: 30 });
  assert.deepEqual(rows.map((r) => r.status), [STATUS.VERIFIED, STATUS.VERIFIED, STATUS.DUPLICATE]);
  assert.ok(state.first_seen['agent:example-engineer|EX-ENG-100']); assert.ok(state.first_seen['agent:other-producer|EX-ENG-100']);
});

test('an exact source that cannot be obtained is reported unavailable, never a fresh empty read', () => {
  const dir = tempDir('snap-');
  const fake = join(dir, 'broker'); writeFileSync(fake, '#!/bin/bash\nexit 1\n'); spawnSync('chmod', ['+x', fake]);
  const tool = new URL('../tools/snapshot-github.sh', import.meta.url).pathname;
  const r = spawnSync('bash', [tool, 'o/r', '5', '12345'], { encoding: 'utf8', env: { ...process.env, ABOS_GH_BROKER: fake } });
  assert.equal(r.status, 3);
  const snap = JSON.parse(r.stdout); assert.match(snap.read_error, /requested source not obtained/); assert.deepEqual(snap.records, []);
  const md = project(handle(snap, { directory, state: { first_seen: {} }, now: snap.observed_at, maxAgeHours: 24 }), { snapshot: snap, now: snap.observed_at, maxSourceAgeMinutes: 30 });
  assert.match(md, /SOURCE UNAVAILABLE/); assert.match(md, /Verified: 0\./);
});

test('an exact comment from another issue is unavailable, not accepted', () => {
  const dir = tempDir('snap-');
  const fake = join(dir, 'broker');
  writeFileSync(fake, `#!/bin/bash\necho '{"id":7,"issue_url":"https://api.github.com/repos/o/r/issues/99","user":{"login":"x","id":1},"created_at":"2026-01-10T11:00:00Z","updated_at":"2026-01-10T11:00:00Z","html_url":"u","body":"b"}'\n`);
  spawnSync('chmod', ['+x', fake]);
  const r = spawnSync('bash', [new URL('../tools/snapshot-github.sh', import.meta.url).pathname, 'o/r', '5', '7'], { encoding: 'utf8', env: { ...process.env, ABOS_GH_BROKER: fake } });
  assert.equal(r.status, 3); assert.match(JSON.parse(r.stdout).read_error, /is not on #5/);
});
