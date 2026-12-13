// A duty that a job already performs closes itself: the job settles its own period, with evidence. Everything else is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './tmp.mjs';
import { validateOccurrence, assess } from '../tools/schedule.mjs';
import { settle } from '../tools/commit.mjs';

const OWNER = 'human:example-owner';
const ID = 'RR-OPS-001@2026-03-23'; const NOW = '2026-03-23T09:00:00Z';
const URL_REF = 'https://example.invalid/runs/42'; const COMMIT_REF = `example-org/example-repo@${'a1'.repeat(20)}`;
const duty = (o = {}) => ({
  id: 'RR-OPS-001', title: 'Daily dashboard refresh', function: 'operations', owner: OWNER, entity: 'Example Ltd', jurisdiction: 'GB',
  timezone: 'Europe/London', source: 'https://example.invalid/policy', due_time: '09:30', rule: { kind: 'calendar', rrule: 'FREQ=DAILY', dtstart: '2026-03-23' },
  lead_time: 'PT2H', acceptance_evidence: 'The new page is live', automation: { status: 'AUTOMATED', trigger: 'refresh job' }, protected: false, ...o,
});
const record = (o = {}) => ({ occurrence_id: ID, responsibility_id: 'RR-OPS-001', ready_at: '2026-03-23T07:30:00.000Z', due_at: '2026-03-23T09:30:00.000Z', owner: OWNER, state: 'scheduled', last_change_at: '2026-03-23T07:30:00.000Z', ...o });
const files = (rs = [duty()], os = [record()]) => {
  const d = tempDir('settle-'); const f = { responsibilities: join(d, 'r.json'), occurrences: join(d, 'o.json') };
  writeFileSync(f.responsibilities, JSON.stringify(rs)); writeFileSync(f.occurrences, JSON.stringify(os)); return f;
};
const read = (f) => readFileSync(f.occurrences, 'utf8');
const refuses = (f, why, { id = ID, ref = URL_REF, now = NOW } = {}) => {
  const before = read(f); assert.throws(() => settle(id, ref, f, now), why); assert.equal(read(f), before, 'a refusal writes nothing');
};
const cli = (f, ...a) => spawnSync(process.execPath, [new URL('../tools/commit.mjs', import.meta.url).pathname, 'settle', '--responsibilities', f.responsibilities, '--occurrences', f.occurrences, ...a], { encoding: 'utf8' });

test('a job settles its own period with a link or a commit: completed, with evidence, and no longer an exception', () => {
  for (const ref of [URL_REF, COMMIT_REF]) {
    const f = files(); const o = settle(ID, ref, f, NOW);
    assert.deepEqual(o, { ...record(), state: 'completed', evidence: [{ ref, observed_at: '2026-03-23T09:00:00.000Z' }], last_change_at: '2026-03-23T09:00:00.000Z' });
    assert.deepEqual(validateOccurrence(o).errors, []); assert.deepEqual(JSON.parse(read(f)), [o]);
    const [r] = assess([duty()], [o], '2026-03-23T10:00:00Z').responsibilities;
    assert.deepEqual(r.exceptions, []); assert.equal(r.last_verified_completion.occurrence_id, ID);
  }
});

test('open states a finished job may close: scheduled, due, running and missed; what the record says already is kept', () => {
  const was = { change_reason: 'Recorded after its due time', evidence: [{ ref: 'https://example.invalid/log', observed_at: '2026-03-23T08:00:00Z' }] };
  for (const o of [record(), record({ state: 'due' }), record({ state: 'running', dispatch_key: 'job-42' }), record({ state: 'missed', ...was })]) {
    const done = settle(ID, URL_REF, files([duty()], [o]), NOW);
    assert.equal(done.state, 'completed', o.state); assert.equal(done.change_reason, o.change_reason); assert.equal(done.dispatch_key, o.dispatch_key);
    assert.deepEqual(done.evidence.map((e) => e.ref), [...(o.evidence || []).map((e) => e.ref), URL_REF]);
  }
});

test('out of scope: a duty no job performs, a protected one, an invalid or unknown one', () => {
  refuses(files([duty({ automation: { status: 'NOT_AUTOMATED', fallback_owner: OWNER } })]), /NOT_AUTOMATED/);
  refuses(files([duty({ protected: true })]), /protected/);
  refuses(files([duty({ owner: 'nobody' })]), /invalid/);
  refuses(files([]), /unknown responsibility/);
  refuses(files([duty(), duty()]), /more than one responsibility/);
});

test('out of scope: a state that needs a person, or a record that is already closed', () => {
  const blocker = { what: 'human:example-owner', since: '2026-03-23T08:00:00Z', unblock_action: 'Grant access', unblock_owner: OWNER };
  for (const o of [record({ state: 'blocked', blocker }), record({ state: 'awaiting_authority' }), record({ state: 'unknown', dispatch_key: 'job-42' }), record({ state: 'cancelled' }), record({ state: 'superseded' }), record({ state: undefined })]) {
    refuses(files([duty()], [o]), /state/);
  }
});

test('out of scope: no record, two records under one id, a period that is not open yet, or another duty\'s record', () => {
  refuses(files([duty()], []), /no record.*materialise/);
  refuses(files([duty()], [record(), record({ state: 'missed' })]), /2 records/);
  refuses(files(), /not open until/, { now: '2026-03-23T07:29:59Z' });
  refuses(files([duty()], [record({ responsibility_id: 'RR-OPS-002' })]), /unknown responsibility|responsibility_id/);
  refuses(files([duty()], [record({ ready_at: 'soon' })]), /ready_at/);
});

test('the record it closes must be valid first: a closed state never hides a broken one', () => {
  for (const o of [record({ state: 'running' }), record({ due_at: 'soon' }), record({ owner: 'nobody' }), record({ evidence: ['a plain note'] }), record({ state: 'completed', evidence: [] })]) {
    refuses(files([duty()], [o]), /the record is invalid/);
  }
});

test('a dispatch key shared with another record is refused: it is not clear which run finished', () => {
  const twin = (o) => record({ occurrence_id: 'RR-OPS-001@2026-03-22', ready_at: '2026-03-22T07:30:00.000Z', due_at: '2026-03-22T09:30:00.000Z', dispatch_key: 'job-42', ...o });
  const mine = record({ state: 'running', dispatch_key: 'job-42' });
  for (const other of [twin({ state: 'running' }), twin({ state: 'unknown' }), twin({ state: 'completed', evidence: [{ ref: COMMIT_REF, observed_at: '2026-03-22T09:00:00Z' }] })]) {
    refuses(files([duty()], [mine, other]), /dispatch_key job-42 is used by 2 records/);
  }
  assert.equal(settle(ID, URL_REF, files([duty()], [mine, twin({ dispatch_key: 'job-41', state: 'running' }), null]), NOW).state, 'completed');
});

test('the README fixes the date when the job starts, and a run past midnight closes the day it started on', () => {
  const text = readFileSync(new URL('../README.md', import.meta.url), 'utf8'); const block = text.split('### Duties that close themselves')[1].split('```sh\n')[1].split('```')[0];
  assert.ok(block.indexOf('date +%F') < block.indexOf('./refresh.sh'), 'the id is made before the job runs'); assert.equal(block.split('date +%F').length, 2);
  const d = tempDir('hook-'); const f = files([duty()], []); const bin = join(d, 'bin'); mkdirSync(bin);
  // A clock that says 23 March until the job has run, and 24 March after it.
  writeFileSync(join(bin, 'date'), `#!/bin/sh\n[ -e "${d}/ran" ] && echo 2026-03-24 || echo 2026-03-23\n`, { mode: 0o755 });
  writeFileSync(join(d, 'refresh.sh'), `#!/bin/sh\ntouch "${d}/ran"\n`, { mode: 0o755 });
  symlinkSync(new URL('../tools', import.meta.url).pathname, join(d, 'tools'));
  const script = block.replaceAll('R.json', f.responsibilities).replaceAll('O.json', f.occurrences).replaceAll(/(commit\.mjs \w+)/g, '$1 --now 2026-03-24T00:10:00Z');
  const r = spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8', cwd: d, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.status, 0, r.stderr); const state = Object.fromEntries(JSON.parse(read(f)).map((o) => [o.occurrence_id, o.state]));
  assert.equal(state[ID], 'completed'); assert.notEqual(state['RR-OPS-001@2026-03-24'], 'completed');
});

test('evidence is an https link or owner/repo@full commit, nothing looser', () => {
  for (const ref of [undefined, '', 'done', 'http://example.invalid/x', 'file:///tmp/log', 'https://', 'https://user:pw@example.invalid/x', 'https://example.invalid/a b', ` ${URL_REF}`, `${URL_REF}\n`, 'a1'.repeat(20), 'example-org/example-repo@abc1234', `https://example.invalid/${'x'.repeat(300)}`]) {
    const f = files(); const before = read(f); assert.throws(() => settle(ID, ref, f, NOW), /evidence/, String(ref)); assert.equal(read(f), before);
  }
});

test('a repeated job changes nothing; different evidence for a closed period is refused', () => {
  const f = files(); const first = settle(ID, URL_REF, f, NOW); const after = read(f);
  assert.deepEqual(settle(ID, URL_REF, f, '2026-03-23T09:05:00Z'), first); assert.equal(read(f), after);
  refuses(f, /already completed/, { ref: COMMIT_REF });
  refuses(files([duty()], [record({ state: 'completed' })]), /the record is invalid/);
});

test('every other record is left as it is, readable or not', () => {
  const others = [{ keep: 'me' }, null, record({ occurrence_id: 'RR-OPS-001@2026-03-24', evidence: ['an older plain note'] })];
  const f = files([duty()], [others[0], others[1], record(), others[2]]); settle(ID, URL_REF, f, NOW);
  const after = JSON.parse(read(f)); assert.deepEqual([after[0], after[1], after[3]], others); assert.equal(after[2].state, 'completed');
});

test('it waits for no one: a held lock refuses, and a bad time is refused', () => {
  const f = files(); mkdirSync(`${f.responsibilities}.lock`); refuses(f, /being written by another process/);
  refuses(files(), /now/, { now: 'soon' });
});

test('the command prints the settled record; a refusal exits 1, a missing option exits 2', () => {
  const f = files(); const ok = cli(f, '--occurrence', ID, '--evidence', URL_REF, '--now', NOW);
  assert.equal(ok.status, 0, ok.stderr); assert.equal(JSON.parse(ok.stdout).state, 'completed');
  const no = cli(f, '--occurrence', 'RR-OPS-001@2026-03-24', '--evidence', URL_REF, '--now', NOW);
  assert.equal(no.status, 1); assert.match(no.stderr, /settle refused/); assert.equal(no.stdout, '');
  for (const a of [['--occurrence', ID], ['--evidence', URL_REF], ['--occurrence', ID, '--evidence'], ['--occurrence', '--evidence', URL_REF]]) assert.equal(cli(f, ...a).status, 2, a.join(' '));
});

test('reached through a symbolic link, the command still runs: it never exits 0 having done nothing', () => {
  const f = files(); const link = join(tempDir('link-'), 'tools'); symlinkSync(new URL('../tools', import.meta.url).pathname, link);
  const r = spawnSync(process.execPath, [join(link, 'commit.mjs'), 'settle', '--responsibilities', f.responsibilities, '--occurrences', f.occurrences, '--occurrence', ID, '--evidence', URL_REF, '--now', NOW], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).state, 'completed'); assert.equal(JSON.parse(read(f))[0].state, 'completed');
});
