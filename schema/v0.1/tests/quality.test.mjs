// Quality scan findings B7-B22 (business-os-connect 38088ad): one test each, written to fail before its fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './tmp.mjs';
import { extract, render, validate } from '../tools/envelope.mjs';
import { checkRoadmap, validateRoadmap, migrateRoadmap } from '../tools/roadmap.mjs';
import { registerCommitment } from '../tools/commit.mjs';
import { addDuration, expectedDues } from '../tools/schedule.mjs';
import { ingest } from '../tools/heartbeat.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const tool = (f) => join(root, 'tools', f);
const ENV = { schema_version: '0.1', profile: 'info-v0', message_id: 'EX-QA-1', from: 'agent:example-a', to: ['agent:example-b'], type: 'STATUS',
  created_at: '2026-01-10T11:55:00Z', expected_response: { kind: 'none' }, authority: { claim: 'information_only' } };

test('B7: the tools load from a folder whose path has a space', () => {
  const d = join(tempDir('b7-'), 'with space'); mkdirSync(d);
  for (const f of ['tools', 'schemas', 'lib']) cpSync(join(root, f), join(d, f), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(d, 'node_modules'));
  for (const m of ['envelope', 'roadmap', 'heartbeat', 'schedule', 'unseen', 'directory']) {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(new URL(`file://${join(d, 'tools', `${m}.mjs`)}`).href.replace(/ /g, '%20'))});`], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${m}: ${r.stderr}`);
  }
});

test('B8: a block whose lines end in CRLF is read', () => {
  const crlf = `Text.\r\n\r\n${render(ENV).replace(/\n/g, '\r\n')}\r\n`;
  assert.deepEqual(extract(crlf).envelope, ENV);
});

test('B9: times are the one strict form: no space, no lower-case t or z, no day the month lacks', () => {
  assert.equal(validate(ENV).valid, true);
  for (const bad of ['2026-01-10t11:55:00z', '2026-01-10 11:55:00Z', '2026-02-30T11:55:00Z']) {
    assert.equal(validate({ ...ENV, created_at: bad }).valid, false, bad);
    assert.equal(validate({ ...ENV, due: bad }).valid, false, `due ${bad}`);
  }
});

const roadmapCli = (doc, ...args) => { const d = tempDir('rm-'); const f = join(d, 'r.json'); writeFileSync(f, JSON.stringify(doc)); return spawnSync(process.execPath, [tool('roadmap.mjs'), ...args.map((a) => (a === 'FILE' ? f : a))], { encoding: 'utf8' }); };
test('B10: an item that is not an object is invalid, not a crash', () => {
  assert.deepEqual(checkRoadmap({ items: [null, 5] }), []);
  assert.equal(validateRoadmap({ items: [null] }).valid, false);
  assert.deepEqual(checkRoadmap({ items: [{ id: 'RM-AB-001', dependencies: 5 }] }), []);
});
test('B11: check --json on an invalid record reports it and exits 1, with no crash', () => {
  const r = roadmapCli({ items: [{ id: 'RM-AB-001', function: 'operations', horizon: 'bogus', status: 'proposed' }] }, 'check', 'FILE', '--json');
  assert.equal(r.status, 1, r.stderr); const out = JSON.parse(r.stdout); assert.equal(out.valid, false); assert.deepEqual(out.views, {});
});
test('B12: a --now that is not a time is a usage error (exit 2), not a stack trace', () => {
  for (const cmd of ['check', 'migrate']) { const r = roadmapCli({ items: [] }, cmd, 'FILE', '--now', 'banana', '--by', 'agent:example-a'); assert.equal(r.status, 2, cmd); assert.match(r.stderr, /--now must be/); assert.doesNotMatch(r.stderr, /RangeError|at /); }
});
test('B13: migrate refuses a history it cannot read instead of dropping it', () => {
  const doc = { items: [{ id: 'RM-AB-001', status: 'missed', history: 'notes kept here' }] };
  assert.throws(() => migrateRoadmap(doc, { by: 'agent:example-a', at: '2026-01-10T12:00:00Z' }), /history is not a list/);
  const r = roadmapCli(doc, 'migrate', 'FILE', '--by', 'agent:example-a'); assert.equal(r.status, 2); assert.match(r.stderr, /history is not a list/); assert.equal(r.stdout, '');
});

const HANDOFF = { title: 'Read the hand-back', owner: 'human:example-owner', due_at: '2026-03-24T15:00:00Z', kind: 'handoff', ref: 'worker-7' };
const commitFiles = () => { const d = tempDir('commit-'); return { responsibilities: join(d, 'r.json'), occurrences: join(d, 'o.json') }; };
test('B14: a commitment is not written while another live process holds the lock', () => {
  const f = commitFiles(); mkdirSync(`${f.responsibilities}.lock`); writeFileSync(join(`${f.responsibilities}.lock`, 'pid'), String(process.pid));
  assert.throws(() => registerCommitment(HANDOFF, f, '2026-03-24T12:00:00Z'), /being written by another process/); assert.equal(existsSync(f.responsibilities), false);
});
test('B14: concurrent callers get distinct ids and lose no record', async () => {
  const f = commitFiles(); const N = 8;
  const one = (i) => new Promise((ok) => { const c = spawn(process.execPath, ['--input-type=module', '-e', `import { registerCommitment } from ${JSON.stringify(tool('commit.mjs'))}; const f = ${JSON.stringify(f)}; for (let t = 0; ; t++) { try { registerCommitment({ ...${JSON.stringify(HANDOFF)}, ref: 'w-${i}' }, f, '2026-03-24T12:00:00Z'); break; } catch (e) { if (!/another process/.test(e.message) || t > 2000) throw e; await new Promise((r) => setTimeout(r, 5)); } }`], { stdio: 'inherit' }); c.on('exit', ok); });
  assert.deepEqual(await Promise.all(Array.from({ length: N }, (_, i) => one(i))), Array(N).fill(0));
  const rs = JSON.parse(readFileSync(f.responsibilities, 'utf8')); const os = JSON.parse(readFileSync(f.occurrences, 'utf8'));
  assert.equal(new Set(rs.map((r) => r.id)).size, N); assert.equal(os.length, N); assert.equal(readdirSync(join(f.responsibilities, '..')).length, 2);
});
test('B15: a due that is not a strict time is refused', () => {
  for (const due_at of ['12', '2026-02-30T10:00:00Z', '2026-03-24 15:00:00Z']) { const f = commitFiles(); assert.throws(() => registerCommitment({ ...HANDOFF, due_at }, f, '2026-03-24T12:00:00Z'), /due_at/, due_at); assert.equal(existsSync(f.responsibilities), false); }
});

test('B16: months move to the same day or the month\'s last day', () => {
  const at = (s, d, sign) => new Date(addDuration(Date.parse(s), d, sign)).toISOString().slice(0, 10);
  assert.equal(at('2026-03-31T00:00:00Z', 'P1M', -1), '2026-02-28');
  assert.equal(at('2026-01-31T00:00:00Z', 'P1M', 1), '2026-02-28');
  assert.equal(at('2024-03-31T00:00:00Z', 'P1M', -1), '2024-02-29');
  assert.equal(at('2026-05-31T00:00:00Z', 'P1M', 1), '2026-06-30');
  assert.equal(at('2026-01-15T00:00:00Z', 'P1Y2M', 1), '2027-03-15');
});
test('B17: an unsupported FREQ is refused, not read as monthly', () => {
  const r = { id: 'RR-OPS-001', timezone: 'UTC', due_time: '09:00', lead_time: 'PT0S', rule: { kind: 'calendar', dtstart: '2026-01-05', rrule: 'FREQ=YEARLY' } };
  assert.throws(() => expectedDues(r, Date.parse('2026-01-01T00:00:00Z'), Date.parse('2026-04-01T00:00:00Z')), /FREQ YEARLY is not supported/);
});

test('B18 (review round 2): a lock whose owner has gone is reported stale and left for one coordinated removal; a missing folder is not busy', () => {
  const d = tempDir('b18-'); const log = join(d, 'receipts.jsonl'); const lock = `${log}.lock`;
  const dead = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim();
  mkdirSync(lock); writeFileSync(join(lock, 'pid'), dead);
  assert.throws(() => ingest(log, () => ({ receipts: [], errors: [] })), (e) => e.code === 'ESTALELOCK' && e.message.includes(lock) && e.message.includes(`pid ${dead}`) && /age \d+s/.test(e.message) && e.message.includes('remove it only if that pid is not running'));
  assert.equal(readFileSync(join(lock, 'pid'), 'utf8'), dead, 'a stale lock is never removed by a writer');
  rmSync(lock, { recursive: true }); mkdirSync(lock); writeFileSync(join(lock, 'pid'), String(process.pid));
  assert.throws(() => ingest(log, () => ({ receipts: [], errors: [] })), /being written by another process/);
  assert.throws(() => ingest(join(d, 'none', 'receipts.jsonl'), () => ({ receipts: [], errors: [] })), (e) => e.code === 'ENOENT');
});
test('review round 2: writers that meet one stale lock at once all refuse, and none removes it', async () => {
  const f = commitFiles(); const lock = `${f.responsibilities}.lock`;
  const dead = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim();
  mkdirSync(lock); writeFileSync(join(lock, 'pid'), dead);
  const one = (i) => new Promise((ok) => { const c = spawn(process.execPath, ['--input-type=module', '-e', `import { registerCommitment } from ${JSON.stringify(tool('commit.mjs'))}; try { registerCommitment({ ...${JSON.stringify(HANDOFF)}, ref: 'w-${i}' }, ${JSON.stringify(f)}, '2026-03-24T12:00:00Z'); } catch (e) { process.exit(e.code === 'ESTALELOCK' ? 3 : 1); }`]); c.on('exit', ok); });
  assert.deepEqual(await Promise.all(Array.from({ length: 6 }, (_, i) => one(i))), Array(6).fill(3));
  assert.equal(readFileSync(join(lock, 'pid'), 'utf8'), dead); assert.equal(existsSync(f.responsibilities), false);
});

test('B19: a thread longer than one page is read whole; a page that fails is a read error', () => {
  const d = tempDir('b19-'); const fake = join(d, 'broker');
  const row = (i) => ({ id: i, user: { login: 'x', id: 1 }, created_at: '2026-01-10T11:00:00Z', updated_at: '2026-01-10T11:00:00Z', html_url: `u${i}`, body: 'b' });
  writeFileSync(join(d, 'p1'), JSON.stringify(Array.from({ length: 100 }, (_, i) => row(i + 1)))); writeFileSync(join(d, 'p2'), JSON.stringify([row(101), row(102)]));
  writeFileSync(fake, `#!/bin/bash\ncase "$2" in *'&page=1') cat ${JSON.stringify(join(d, 'p1'))};; *'&page=2') [ -f ${JSON.stringify(join(d, 'fail'))} ] && exit 1; cat ${JSON.stringify(join(d, 'p2'))};; *) exit 1;; esac\n`); chmodSync(fake, 0o755);
  const run = () => spawnSync('bash', [tool('snapshot-github.sh'), 'o/r', '5'], { encoding: 'utf8', env: { ...process.env, ABOS_GH_BROKER: fake } });
  const ok = run(); assert.equal(ok.status, 0, ok.stderr); assert.equal(JSON.parse(ok.stdout).records.length, 102);
  writeFileSync(join(d, 'fail'), ''); const bad = run(); assert.equal(bad.status, 3); const s = JSON.parse(bad.stdout); assert.deepEqual(s.records, []); assert.match(s.read_error, /source read failed/);
});

test('B22: the scratch folder goes when it cannot be opened', () => {
  const parent = tempDir('b22-');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const fs = (await import('node:fs')).default; const { syncBuiltinESMExports } = await import('node:module'); const real = fs.openSync; fs.openSync = (p, f, ...a) => { if (typeof f === 'number' && (f & fs.constants.O_DIRECTORY)) throw Object.assign(new Error('no'), { code: 'EACCES' }); return real(p, f, ...a); }; syncBuiltinESMExports(); const { runGate } = await import(${JSON.stringify(tool('health-gate'))}); try { await runGate(['true'], { machine: 'm', parent: ${JSON.stringify(parent)}, report: (x) => console.log(JSON.stringify(x)) }); } catch {}`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(readdirSync(parent), []); assert.doesNotMatch(r.stdout, /cleanup incomplete/);
});
