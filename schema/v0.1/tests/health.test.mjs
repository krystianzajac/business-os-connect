import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { symlinkSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { constants } from 'node:os';
import { tempDir } from './tmp.mjs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
import cp, { spawnSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { collect, findings } from '../tools/health.mjs';
import { runGate } from '../tools/health-gate';

const now = Date.parse('2026-11-30T03:00:00Z');
const gb = 1e9;
const measure = (value, unit) => ({ value, unit });
const sample = (free = 120, at = now, total = 500) => ({
  machine: 'fixture', observed_at: new Date(at).toISOString(),
  disk_free: measure(free * gb, 'bytes'), disk_total: measure(total * gb, 'bytes'),
  inodes_free: measure(150000, 'inodes'), memory_pressure: measure('normal', 'level'),
  swap_used: measure(0, 'bytes'), swap_total: measure(0, 'bytes'),
});
const levels = (s, history = []) => findings(s, history, now).map(f => f.level);

test('disk floors use decimal GB or percentage, whichever is reached first', () => {
  assert.deepEqual(levels(sample()), []);
  assert.deepEqual(levels(sample(80, now, 300)), []);
  assert.deepEqual(levels(sample(79, now, 300)), ['warn']);
  assert.deepEqual(levels(sample(50, now, 300)), ['warn']);
  assert.deepEqual(levels(sample(49, now, 300)), ['stop']);
  assert.deepEqual(levels(sample(150, now, 1000)), ['warn']);
  assert.deepEqual(levels(sample(90, now, 1000)), ['stop']);
});

test('missing, negative, stale, future and backwards time cannot clear the gate', () => {
  for (const s of [null, {}, sample(-1), sample(600), sample(120, now - 600000),
    sample(120, now + 1), { ...sample(), disk_free: measure('unknown', 'bytes') },
    { ...sample(), disk_free: measure(120, 'GB') }]) assert.ok(levels(s).includes('stop'));
  assert.ok(levels(sample(), [sample(130, now + 1)]).includes('stop'));
  assert.ok(levels(sample(), [sample(130)]).includes('stop'));
  assert.ok(levels({ ...sample(), inodes_free: measure('unknown', 'inodes') }).includes('warn'));
  assert.ok(levels({ ...sample(), inodes_free: measure(0, 'inodes') }).includes('stop'));
});

test('runway uses current rate, same machine and capacity and a finite time window', () => {
  const before = now - 60000;
  assert.ok(levels(sample(120), [sample(130, now - 300000)]).includes('stop'));
  assert.deepEqual(levels(sample(120), [sample(120.1, before)]), []);
  assert.deepEqual(levels(sample(120), [sample(115, before)]), []);
  assert.ok(!levels(sample(), [{ ...sample(140, before), machine: 'other' }]).includes('stop'));
  assert.ok(!levels(sample(), [sample(200, before, 900)]).includes('stop'));
  assert.ok(!levels(sample(), [sample(300, now - 24 * 3600000)]).includes('stop'));
});

test('rapid inode depletion stops even when the byte count stays flat', () => {
  const earlier = { ...sample(120, now - 300000), inodes_free: measure(200000, 'inodes') };
  assert.ok(levels(sample(), [earlier]).includes('stop'));
  assert.ok(!levels(sample(), [{ ...earlier, inodes_free: measure(150001, 'inodes') }]).includes('stop'));
});

test('pressure and swap distinguish critical, stalled and unreadable readings', () => {
  const pressure = (value, unit) => levels({ ...sample(), memory_pressure: measure(value, unit) });
  assert.deepEqual(pressure('critical', 'level'), ['stop']);
  assert.deepEqual(pressure('warning', 'level'), ['warn']);
  assert.deepEqual(pressure(0, 'percent'), []);
  assert.deepEqual(pressure(2.13, 'percent'), ['warn']);
  assert.deepEqual(pressure(120, 'percent'), ['warn']);
  assert.deepEqual(levels({ ...sample(), swap_used: measure(-1, 'bytes') }), ['warn']);
});

const disk = () => ({ blocks: 100000000n, bavail: 50000000n, bsize: 4096n, files: 0n, ffree: 0n });
test('Linux and macOS collectors preserve units and unavailable data', () => {
  const options = { disk, now: () => now };
  const linux = collect('fixture', '.', { ...options, platform: 'linux', read: path => {
    if (path === '/proc/meminfo') return 'SwapTotal: 1024 kB\nSwapFree: 768 kB\n';
    if (path === '/proc/pressure/memory') return 'some avg10=2.13 avg60=1.00 avg300=0.01 total=42\n';
    throw Error('unexpected path');
  } });
  assert.deepEqual(linux.swap_used, measure(256 * 1024, 'bytes'));
  assert.deepEqual(linux.memory_pressure, measure(2.13, 'percent'));
  assert.deepEqual(linux.inodes_free, measure('unknown', 'inodes'));
  const complete = collect('fixture', '.', { ...options, platform: 'linux',
    disk: () => ({ ...disk(), files: 100n, ffree: 35n }), read: () => 'SwapTotal: 1024 kB\nSwapFree: 768 kB\n' });
  assert.deepEqual(complete.inodes_free, measure(35, 'inodes'));
  assert.deepEqual(complete.swap_total, measure(1024 * 1024, 'bytes'));
  const mac = collect('fixture', '.', { ...options, platform: 'darwin',
    sysctl: key => key === 'vm.swapusage' ? 'total = 1.00G used = 16.00M free = 1008.00M' : '4' });
  assert.deepEqual(mac.swap_used, measure(16 * 1024 ** 2, 'bytes'));
  assert.deepEqual(mac.memory_pressure, measure('critical', 'level'));
  const fail = () => { throw Error('unavailable'); };
  const missing = collect('fixture', '.', { ...options, platform: 'darwin', sysctl: fail, disk: fail });
  assert.equal(missing.machine, 'fixture');
  assert.equal(missing.observed_at, new Date(now).toISOString());
  for (const name of ['disk_free','disk_total','inodes_free','swap_used','swap_total','memory_pressure'])
    assert.equal(missing[name].value, 'unknown');
  assert.ok(levels(missing).includes('stop'));
  assert.throws(() => collect('', '.'));
});

async function isolated(work) {
  const parent = tempDir('health-test-');
  try {
    await work(parent);
    assert.deepEqual(readdirSync(parent), [], 'the gate removed everything it created');
  } finally { rmSync(parent, { recursive: true, force: true }); }
}

const options = parent => ({ parent, machine: 'fixture', read: () => sample(), now: () => now,
  intervalMs: 20, graceMs: 100, report() {} });

test('gate preflight, command failure, spawn failure and scratch cleanup', async () => isolated(async parent => {
  const opts = options(parent);
  assert.equal(await runGate(['/nonexistent-health-command'], { ...opts, read: () => sample(1) }), 75);
  assert.equal(await runGate(['/nonexistent-health-command'], opts), 127);
  const code = "const fs=require('node:fs'); if(fs.realpathSync(process.cwd())!==fs.realpathSync(process.env.TMPDIR)) process.exit(99); fs.writeFileSync('local','x'); process.exit(23)";
  assert.equal(await runGate([process.execPath, '-e', code], { ...opts, intervalMs: 10000 }), 23);
}));

test('stop escalates against the owned group, including a child ignoring TERM, and spares a bystander',
  { timeout: 10000 }, async () => isolated(async parent => {
    const bystander = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    const closed = once(bystander, 'exit');
    let childPid;
    const start = Date.now();
    function read(dir) {
      try {
        childPid = Number(readFileSync(join(dir, 'ready'), 'utf8'));
        return sample(1, Date.now());
      } catch (err) { if (err.code !== 'ENOENT') throw err; }
      if (Date.now() - start > 4000) throw Error('fixture startup timed out');
      return sample(120, Date.now());
    }
    try {
      const nested = "process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync('ready',String(process.pid)); setInterval(()=>{},1000)";
      const leader = "require('node:child_process').spawn(process.execPath,['-e',process.argv[1]],{stdio:'ignore'}); setInterval(()=>{},1000)";
      const status = await runGate([process.execPath, '-e', leader, nested], {
        ...options(parent), read, now: Date.now,
      });
      assert.equal(status, 75);
      assert.ok(childPid > 0);
      // A Linux container's PID 1 may not promptly reap an orphaned, already dead child.
      try {
        process.kill(childPid, 0);
        assert.equal(process.platform, 'linux');
        assert.match(readFileSync(`/proc/${childPid}/stat`, 'utf8'), /\) Z /);
      } catch (err) { if (err.code !== 'ESRCH' && err.code !== 'ENOENT') throw err; }
      assert.doesNotThrow(() => process.kill(bystander.pid, 0));
    } finally { bystander.kill('SIGKILL'); await closed; }
}));

const stopSignals = ['SIGTERM', 'SIGQUIT', 'SIGUSR2', 'SIGALRM', 'SIGABRT', 'SIGXCPU']
  .filter(signal => constants.signals[signal]);
for (const signal of stopSignals) test(`interruption by ${signal} cleans scratch and preserves the signal exit code`, { timeout: 10000 }, async () => isolated(async parent => {
  const module = new URL('../tools/health-gate', import.meta.url).href;
  const code = `
    import { runGate } from ${JSON.stringify(module)};
    const child = "const fs = require('node:fs'); fs.writeFileSync('owned', 'x'); console.log(process.pid); setTimeout(() => {}, 3000)";
    process.exitCode = await runGate([process.execPath, '-e', child], {
      parent: process.argv[1], machine: 'fixture', read: () => (${JSON.stringify(sample())}),
      now: () => ${now}, intervalMs: 10000, graceMs: 100,
    });
  `;
  const guard = spawn(process.execPath, ['--input-type=module', '-e', code, parent], { stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = once(guard, 'exit');
  let childPid;
  try {
    const ready = await Promise.race([once(guard.stdout, 'data').then(([chunk]) => String(chunk)), ended]);
    childPid = Number(ready);
    assert.ok(childPid > 0);
    guard.kill(signal);
    assert.deepEqual(await ended, [128 + constants.signals[signal], null]);
    assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
    childPid = undefined;
  } finally {
    if (guard.exitCode === null && guard.signalCode === null) guard.kill('SIGTERM');
    await ended;
    if (childPid > 0) {
      try { process.kill(-childPid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
    }
  }
}));

test('short bursts need a floor within five minutes, and sustained loss uses the history', () => {
  const latest = sample(190);
  const tenSecondsAgo = sample(190.2, now - 10000);
  assert.deepEqual(levels(latest, [tenSecondsAgo]), []);
  assert.deepEqual(levels(latest, [sample(190, now - 300000), tenSecondsAgo]), []);
  assert.ok(levels(sample(51), [sample(52, now - 10000)]).includes('stop'));
  assert.ok(levels(latest, [sample(205, now - 300000), sample(190, now - 10000)]).includes('stop'));
  assert.deepEqual(levels(sample(190), [sample(195, now - 120000), sample(190, now - 60000)]), []);
});

test('gaps use real elapsed time and skip unreadable earlier values per metric', () => {
  const earlier = sample(201, now - 360000);
  assert.ok(levels(sample(190), [earlier]).includes('stop'));
  assert.ok(!levels(sample(190), [sample(201, now - 3600000)]).includes('stop'));
  assert.ok(levels(sample(190), [earlier, { ...sample(190, now - 10000),
    disk_free: measure('unknown', 'bytes') }]).includes('stop'));
  const inodes = { ...earlier, inodes_free: measure(180000, 'inodes') };
  assert.ok(findings(sample(), [inodes, { ...sample(120, now - 10000),
    inodes_free: measure('unknown', 'inodes') }], now).some(f => /run out/.test(f.reason)));
  assert.deepEqual(levels(sample(190), [sample(400, now - 600000), sample(190, now - 300000)]), []);
});

test('a missing history entry does not hide the earlier readable sample', () => {
  for (const missing of [null, {}, { ...sample(190, now - 10000), disk_free: measure('unknown', 'bytes') }]) {
    assert.ok(levels(sample(190), [sample(201, now - 360000), missing]).includes('stop'));
  }
});

test('the decision clock must be supplied, and backwards time stops a rising disk', () => {
  assert.ok(findings({ ...sample(), observed_at: new Date().toISOString() }, []).some(f => f.level === 'stop'));
  assert.ok(levels(sample(190), [sample(180, now + 1)]).includes('stop'));
});

test('the gate sees cumulative loss across polls', async () => isolated(async parent => {
  const command = [process.execPath, '-e', 'setTimeout(() => process.exit(42), 400)'];
  // Only the five-minute trend reaches the floor within two hours.
  const readings = [sample(205, now - 300000), sample(190.1, now - 20000), sample(190, now)];
  let index = 0;
  const reports = [];
  assert.equal(await runGate(command, { ...options(parent), intervalMs: 30,
    read: () => readings[Math.min(index++, readings.length - 1)],
    now: () => Date.parse(readings[Math.min(index - 1, readings.length - 1)].observed_at),
    report: f => reports.push(f) }), 75);
  assert.equal(index, 3);
  assert.ok(reports.some(f => /disk reaches/.test(f.reason)));
}));

test('the gate stops the running command when a later read throws', async () => isolated(async parent => {
  let calls = 0;
  const reports = [];
  assert.equal(await runGate([process.execPath, '-e', 'setTimeout(() => process.exit(42), 400)'], {
    ...options(parent), intervalMs: 20, report: f => reports.push(f),
    read() { if (calls++ === 0) return sample(); throw Error('fixture'); },
  }), 75);
  assert.deepEqual(reports, [{ level: 'stop', reason: 'Health reading failed' }]);
}));

test('cleanup failures keep the command status and report a path-free finding', async t => isolated(async parent => {
  const original = fs.rmSync;
  const failure = t.mock.method(fs, 'rmdirSync', () => { throw Error('fixture private path'); });
  syncBuiltinESMExports();
  const reports = [];
  try {
    const status = await runGate([process.execPath, '-e', 'process.exit(23)'], {
      ...options(parent), intervalMs: 10000, report: f => reports.push(f),
    });
    assert.equal(status, 23);
    assert.ok(reports.some(f => f.level && /remov|clean/i.test(f.reason)));
    assert.doesNotMatch(JSON.stringify(reports), /fixture private path/);
  } finally {
    failure.mock.restore();
    syncBuiltinESMExports();
    for (const name of readdirSync(parent)) original(join(parent, name), { recursive: true });
  }
}));

test('a replacement scratch folder is reported and survives cleanup', async () => isolated(async parent => {
  const reports = [];
  const command = "const fs=require('node:fs'), d=process.cwd(); fs.renameSync(d, d+'.saved'); fs.mkdirSync(d); fs.writeFileSync(d+'/keep','sentinel'); process.exit(19)";
  try {
    assert.equal(await runGate([process.execPath, '-e', command], { ...options(parent),
      intervalMs: 10000, report: f => reports.push(f) }), 19);
    const name = readdirSync(parent).find(n => !n.endsWith('.saved'));
    assert.equal(readFileSync(join(parent, name, 'keep'), 'utf8'), 'sentinel');
    assert.ok(reports.some(f => /replac/i.test(f.reason)));
  } finally {
    for (const name of readdirSync(parent)) rmSync(join(parent, name), { recursive: true });
  }
}));

test('the macOS collector supplies a stable locale and reports byte units', t => {
  const locales = [];
  const mock = t.mock.method(cp, 'execFileSync', (_cmd, args, opts) => {
    locales.push(opts.env?.LC_ALL);
    return args.includes('vm.swapusage') ? 'total = 1.00G used = 16.00M' : '1';
  });
  syncBuiltinESMExports();
  try {
    const data = collect('fixture', '.', { disk, platform: 'darwin', now: () => now });
    assert.deepEqual(locales, ['C', 'C']);
    assert.deepEqual(data.disk_free, measure(50000000 * 4096, 'bytes'));
    assert.deepEqual(data.disk_total, measure(100000000 * 4096, 'bytes'));
    assert.deepEqual(data.swap_total, measure(1024 ** 3, 'bytes'));
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test('termination handlers cover scratch creation', async t => isolated(async parent => {
  const before = stopSignals.map(signal => process.listenerCount(signal));
  const registered = new Set();
  const on = process.on;
  const spy = t.mock.method(process, 'on', function (signal, handler) {
    if (stopSignals.includes(signal)) {
      assert.deepEqual(readdirSync(parent), [], signal);
      registered.add(signal);
    }
    return on.call(this, signal, handler);
  });
  try {
    assert.equal(await runGate(['unused'], { ...options(parent), read: () => sample(1) }), 75);
    assert.deepEqual(registered, new Set(stopSignals));
  } finally { spy.mock.restore(); }
  assert.deepEqual(stopSignals.map(signal => process.listenerCount(signal)), before);
}));

test('direct and linked command lines run, fail closed and keep paths out of diagnostics', async () => isolated(async parent => {
  const health = fileURLToPath(new URL('../tools/health.mjs', import.meta.url));
  const gate = fileURLToPath(new URL('../tools/health-gate', import.meta.url));
  const healthLink = join(parent, 'health-link');
  const gateLink = join(parent, 'gate-link');
  symlinkSync(health, healthLink);
  symlinkSync(gate, gateLink);
  const counters = `
    import fs from 'node:fs';
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    fs.statfsSync = () => ({ bsize: 4096n, blocks: 100000000n, bavail: 50000000n, files: 500n, ffree: 300n });
    cp.execFileSync = (_bin, args) => args.includes('vm.swapusage') ? 'total = 1.00G used = 0.00M' : '1';
    syncBuiltinESMExports();
  `;
  const preload = 'data:text/javascript,' + encodeURIComponent(counters);
  const cli = (tool, args, tmp = parent) => spawnSync(process.execPath, ['--import', preload, tool, ...args], {
    encoding: 'utf8', timeout: 5000, env: { ...process.env, TMPDIR: tmp },
  });
  try {
    for (const tool of [health, healthLink]) {
      assert.equal(cli(tool, []).status, 2);
      const ok = cli(tool, ['--machine', 'fixture']);
      assert.equal(ok.status, 0);
      const data = JSON.parse(ok.stdout);
      assert.equal(data.machine, 'fixture');
      assert.equal(data.disk_free.unit, 'bytes');
    }
    for (const tool of [gate, gateLink]) {
      assert.equal(cli(tool, []).status, 2);
      const args = ['--machine', 'fixture', '--', process.execPath, '-e', 'process.exit(23)'];
      const ok = cli(tool, args);
      assert.equal(ok.status, 23, ok.stderr);
      const failure = cli(tool, args, join(parent, 'missing'));
      assert.equal(failure.status, 1, failure.stderr);
      assert.ok(failure.stderr.trim());
      assert.ok(!failure.stderr.includes(parent));
      assert.doesNotMatch(failure.stderr, /\n\s+at /);
    }
  } finally { rmSync(healthLink); rmSync(gateLink); }
}));

test('warm-up uses the five-minute runway until the first full five minutes of history', () => {
  const current = sample(196);
  assert.deepEqual(levels(current, [sample(197, now - 30000), sample(196.5, now - 15000)]), []);
  // Identical rate on both sides of the history boundary. The runway is 73 minutes.
  for (const elapsed of [299999, 300000]) {
    const earlier = sample(196 + elapsed / 30000, now - elapsed);
    const history = [earlier, sample(196.5, now - 15000)];
    assert.equal(levels(current, history).includes('stop'), elapsed === 300000);
  }
  // A five-minute runway during warm-up still stops. The latest interval can also be flat.
  for (const middle of [sample(80.5, now - 5000), sample(80, now - 5000)]) {
    assert.ok(levels(sample(80), [sample(81, now - 10000), middle]).includes('stop'));
  }
});

test('only valid units and the latest capacity can supply a comparable baseline', () => {
  const current = sample();
  const earlier = sample(180, now - 300000);
  for (const [name, wrong] of [['disk_total', 'GB'], ['disk_free', 'GB'], ['inodes_free', 'bytes'],
    ['swap_total', 'GB'], ['swap_used', 'GB'], ['memory_pressure', 'percent']]) {
    const altered = { ...current, [name]: { ...current[name], unit: wrong } };
    assert.deepEqual(levels(altered), [name.startsWith('disk_') ? 'stop' : 'warn'], name);
  }
  for (const history of [[{ ...earlier, disk_free: measure(180 * gb, 'GB') }],
    [earlier, sample(200, now - 10000, 800)], [sample(200, now - 300000, 800)]]) {
    assert.deepEqual(findings(current, history, now), [{ level: 'warn', reason: 'Comparable earlier reading unavailable' }]);
  }
});

test('the sustained trend includes two hours exactly and clears longer runways', () => {
  for (const [drop, stops] of [[5, true], [4, false]]) {
    // 120 GB above the floor, falling by 5 or 4 GB every five minutes.
    assert.equal(levels(sample(170), [sample(170 + drop, now - 300000)]).includes('stop'), stops);
  }
});

test('the gate retains a readable inode baseline across a full window of missing counts', async () => isolated(async parent => {
  const readings = [sample(120, now - 600000), sample(120, now - 350000),
    sample(120, now - 10000), sample()];
  readings[0].inodes_free.value = 200000;
  readings[1].inodes_free.value = readings[2].inodes_free.value = 'unknown';
  let index = -1;
  const reports = [];
  const status = await runGate([process.execPath, '-e', 'setTimeout(() => process.exit(42), 400)'], {
    ...options(parent), intervalMs: 15,
    read: () => readings[++index] ?? sample(1),
    now: () => Date.parse((readings[index] ?? sample(1)).observed_at),
    report: f => reports.push(f),
  });
  assert.equal(status, 75);
  assert.equal(index, 3);
  assert.ok(reports.some(f => f.level === 'stop' && /inodes run out/.test(f.reason)));
}));

test('a command that removes its empty scratch directory emits no cleanup warning', async () => isolated(async parent => {
  const reports = [];
  const status = await runGate([process.execPath, '-e', "require('node:fs').rmdirSync(process.cwd())"], {
    ...options(parent), intervalMs: 10000, report: f => reports.push(f),
  });
  assert.equal(status, 0);
  assert.deepEqual(reports, []);
}));

for (const mode of [0o000, 0o500]) test(`cleanup removes a restricted scratch tree (mode ${mode.toString(8)})`, async () => isolated(async parent => {
  // The sentinel stands outside scratch. Both its mode and contents must survive.
  const outside = join(parent, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(join(outside, 'keep'), 'sentinel');
  fs.chmodSync(outside, 0o500);
  let scratch;
  try {
    const child = `
      const fs = require('node:fs');
      fs.mkdirSync('nested');
      fs.writeFileSync('nested/result', 'fixture');
      fs.symlinkSync(process.argv[1], 'nested/link');
      fs.chmodSync('nested', ${mode});
      fs.chmodSync('.', ${mode});
      process.exit(23);
    `;
    const reports = [];
    const result = await runGate([process.execPath, '-e', child, outside], { ...options(parent),
      intervalMs: 10000, read: dir => { scratch = dir; return sample(); }, report: f => reports.push(f) });
    assert.equal(result, 23);
    assert.deepEqual(readdirSync(parent), ['outside']);
    assert.deepEqual(reports, []);
    assert.equal(fs.statSync(outside).mode & 0o777, 0o500);
    assert.equal(readFileSync(join(outside, 'keep'), 'utf8'), 'sentinel');
  } finally {
    if (scratch && fs.existsSync(scratch)) {
      fs.chmodSync(scratch, 0o700);
      const nested = join(scratch, 'nested');
      if (fs.existsSync(nested)) fs.chmodSync(nested, 0o700);
      rmSync(scratch, { recursive: true });
    }
    fs.chmodSync(outside, 0o700);
    rmSync(outside, { recursive: true });
  }
}));

test('the gate keeps the disk baseline after it crosses the history cutoff', async () => isolated(async parent => {
  const readings = [sample(206, now - 311000), sample(201, now - 10000), sample(199)];
  let index = -1;
  const reports = [];
  const status = await runGate([process.execPath, '-e', 'setTimeout(() => process.exit(42), 400)'], {
    ...options(parent), intervalMs: 15,
    read: () => readings[++index] ?? sample(1),
    now: () => Date.parse((readings[index] ?? sample(1)).observed_at),
    report: f => reports.push(f),
  });
  assert.equal(status, 75);
  assert.equal(index, 2);
  assert.ok(reports.some(f => f.level === 'stop' && /disk reaches/.test(f.reason)));
}));

test('a renamed scratch directory is reported and left at its new location', async () => isolated(async parent => {
  const reports = [];
  const command = "const fs=require('node:fs'); fs.renameSync(process.cwd(), process.cwd()+'.saved')";
  try {
    assert.equal(await runGate([process.execPath, '-e', command], { ...options(parent),
      intervalMs: 10000, report: f => reports.push(f) }), 0);
    assert.ok(reports.some(f => /moved/.test(f.reason)));
    assert.equal(readdirSync(parent).length, 1);
  } finally {
    for (const name of readdirSync(parent)) fs.rmdirSync(join(parent, name));
  }
}));

test('an immutable macOS file is reported and keeps the command status', { skip: process.platform !== 'darwin' }, async () => isolated(async parent => {
  let scratch;
  const reports = [];
  const code = "require('node:fs').writeFileSync('locked','fixture'); require('node:child_process').execFileSync('/usr/bin/chflags',['uchg','locked']); process.exit(23)";
  try {
    assert.equal(await runGate([process.execPath, '-e', code], { ...options(parent), intervalMs: 10000,
      read: dir => { scratch = dir; return sample(); }, report: f => reports.push(f) }), 23);
    assert.deepEqual(reports, [{ level: 'warn', reason: 'Could not remove scratch directory' }]);
    assert.equal(readFileSync(join(scratch, 'locked'), 'utf8'), 'fixture');
  } finally {
    if (scratch && fs.existsSync(join(scratch, 'locked'))) {
      cp.execFileSync('/usr/bin/chflags', ['nouchg', join(scratch, 'locked')]);
      rmSync(scratch, { recursive: true });
    }
  }
}));
