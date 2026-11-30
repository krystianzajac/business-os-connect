// node tools/health.mjs --machine LABEL [--path PATH]
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const unknown = 'unknown';
const measure = (value, unit) => ({ value: value ?? unknown, unit });
const count = n => Number.isSafeInteger(n) && n >= 0;
const labelOk = label => typeof label === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(label);
function attempt(fn) {
  try { return fn(); } catch { return undefined; }
}
function macBytes(report, field) {
  const match = new RegExp('\\b' + field + '\\s*=\\s*([0-9]+(?:\\.[0-9]+)?)([BKMGT])\\b').exec(report);
  if (!match) return;
  const bytes = Math.round(Number(match[1]) * 1024 ** 'BKMGT'.indexOf(match[2]));
  if (count(bytes)) return bytes;
}
function linuxBytes(report, field) {
  const match = new RegExp('^' + field + ':\\s*(\\d+)\\s+kB$', 'm').exec(report);
  const bytes = match && Number(match[1]) * 1024;
  if (count(bytes)) return bytes;
}

export function collect(machine, path = tmpdir(), {
  disk = p => statfsSync(p, { bigint: true }), now = Date.now, platform = process.platform,
  read = p => readFileSync(p, 'utf8'),
  sysctl = key => execFileSync('/usr/sbin/sysctl', ['-n', key], {
    env: { LC_ALL: 'C' }, timeout: 1500, maxBuffer: 8192, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim(),
} = {}) {
  if (!labelOk(machine)) throw Error('Supply a machine label of 1 to 64 letters, digits, dots, underscores or hyphens');
  const fs = attempt(() => disk(path));
  const blockSize = fs?.frsize || fs?.bsize;
  const blocks = n => {
    const bytes = attempt(() => Number(n * blockSize));
    if (blockSize > 0 && count(bytes)) return bytes;
  };
  const inodes = Number(fs?.ffree);
  let pressure, swapUsed, swapTotal;
  const linux = platform === 'linux';
  if (linux) {
    const memory = attempt(() => read('/proc/meminfo'));
    swapTotal = linuxBytes(memory, 'SwapTotal');
    const free = linuxBytes(memory, 'SwapFree');
    if (count(free) && count(swapTotal) && free <= swapTotal) swapUsed = swapTotal - free;
    const psi = attempt(() => read('/proc/pressure/memory'));
    const match = /^some avg10=(\d+(?:\.\d+)?)\s/m.exec(psi);
    if (match && Number(match[1]) <= 100) pressure = Number(match[1]);
  } else if (platform === 'darwin') {
    const swap = attempt(() => sysctl('vm.swapusage'));
    swapUsed = macBytes(swap, 'used');
    swapTotal = macBytes(swap, 'total');
    const level = attempt(() => sysctl('kern.memorystatus_vm_pressure_level'));
    pressure = new Map([['1', 'normal'], ['2', 'warning'], ['4', 'critical']]).get(level);
  }
  return {
    machine, observed_at: new Date(now()).toISOString(),
    disk_free: measure(blocks(fs?.bavail), 'bytes'), disk_total: measure(blocks(fs?.blocks), 'bytes'),
    inodes_free: measure(fs?.files > 0 && count(inodes) && fs.ffree <= fs.files ? inodes : undefined, 'inodes'),
    memory_pressure: measure(pressure, linux ? 'percent' : 'level'),
    swap_used: measure(swapUsed, 'bytes'), swap_total: measure(swapTotal, 'bytes'),
  };
}

export const trendWindowMs = 300000;
const timestamp = s => typeof s === 'string' ? Date.parse(s) : NaN;
function quantity(reading, name, unit) {
  const q = reading?.[name];
  return q?.unit === unit && count(q.value) ? q.value : NaN;
}

// Use the most recent readable point at least five minutes back, or all the
// available history during warm-up. A short history or the latest interval
// warrants a stop only when it projects five minutes or less to the floor.
function trend(current, history, name, unit, floor) {
  const value = quantity(current, name, unit);
  const total = quantity(current, 'disk_total', 'bytes');
  const at = timestamp(current.observed_at);
  if (!Number.isFinite(value) || value < floor || (name === 'disk_free' && value > total)) return;
  let samples = 0;
  let previousTime = at;
  let runway;
  for (let i = history.length - 1; i >= 0; i--) {
    const earlier = history[i];
    if (!labelOk(earlier?.machine)) continue;
    if (earlier.machine !== current.machine) break;
    const capacity = quantity(earlier, 'disk_total', 'bytes');
    if (Number.isFinite(capacity) && capacity !== total) break;
    const time = timestamp(earlier.observed_at);
    if (!Number.isFinite(time)) continue;
    if (time >= previousTime) return 'clock';
    previousTime = time;
    const before = quantity(earlier, name, unit);
    if (capacity !== total || !Number.isFinite(before) || (name === 'disk_free' && before > total)) continue;
    const elapsed = at - time;
    runway = before > value ? elapsed * ((value - floor) / (before - value)) : Infinity;
    samples++;
    if (samples === 1 && runway <= trendWindowMs) return 'stop';
    if (elapsed >= trendWindowMs) return runway <= 7200000 ? 'stop' : 'clear';
  }
  if (!samples) return 'unknown';
  return runway <= trendWindowMs ? 'stop' : 'clear';
}

// History is chronological, from the same sampling stream. A first sample can assess floors only.
// Missing disk or time data stops a run. Unavailable ancillary counters produce warnings.
// Linux pressure is PSI "some" averaged over ten seconds. Swap occupancy alone has no stop floor.
export function findings(current, history = [], now, {
  warnBytes = 80e9, stopBytes = 50e9, warnPercent = 20, stopPercent = 10,
} = {}) {
  if (![warnBytes, stopBytes].every(count) || warnBytes < stopBytes ||
      ![warnPercent, stopPercent].every(p => Number.isFinite(p) && p >= 0 && p <= 100) ||
      warnPercent < stopPercent) throw Error('Invalid disk floors');
  const out = [];
  const add = (level, reason) => out.push({ level, reason });
  const at = timestamp(current?.observed_at);
  if (!labelOk(current?.machine) || !Number.isFinite(now) || !Number.isFinite(at) || at > now || now - at > trendWindowMs) {
    add('stop', 'Missing, stale or future reading');
    return out;
  }

  const free = quantity(current, 'disk_free', 'bytes');
  const total = quantity(current, 'disk_total', 'bytes');
  const stop = Math.max(stopBytes, total * stopPercent / 100);
  if (!(total > 0 && free >= 0 && free <= total)) add('stop', 'Disk space is unknown or inconsistent');
  else if (free === 0 || free < stop) add('stop', 'Disk below stop floor');
  else if (free < Math.max(warnBytes, total * warnPercent / 100)) add('warn', 'Disk below warning floor');

  const inodes = quantity(current, 'inodes_free', 'inodes');
  if (inodes === 0) add('stop', 'No free inodes');
  else if (!Number.isFinite(inodes)) add('warn', 'Free inode count unknown');
  const pressure = current.memory_pressure;
  if (pressure?.unit === 'percent' && Number.isFinite(pressure.value) && pressure.value >= 0 && pressure.value <= 100) {
    if (pressure.value > 0) add('warn', 'Linux recorded memory stalls in the ten-second average');
  } else if (pressure?.unit === 'level' && pressure.value === 'critical') add('stop', 'Critical memory pressure');
  else if (pressure?.unit === 'level' && pressure.value === 'warning') add('warn', 'Elevated memory pressure');
  else if (pressure?.unit !== 'level' || pressure.value !== 'normal') add('warn', 'Memory pressure unknown');
  const used = quantity(current, 'swap_used', 'bytes');
  if (!(used >= 0 && used <= quantity(current, 'swap_total', 'bytes'))) add('warn', 'Swap usage unknown or inconsistent');

  if (history.length) {
    const diskTrend = trend(current, history, 'disk_free', 'bytes', stop);
    const inodeTrend = trend(current, history, 'inodes_free', 'inodes', 0);
    if (diskTrend === 'clock' || inodeTrend === 'clock') add('stop', 'Sample time did not advance');
    if (diskTrend === 'unknown' || inodeTrend === 'unknown') add('warn', 'Comparable earlier reading unavailable');
    if (diskTrend === 'stop') add('stop', 'At the current rate the disk reaches the stop floor within two hours');
    if (inodeTrend === 'stop') add('stop', 'At the current rate free inodes run out within two hours');
  }
  return out;
}

export function isMain(url) {
  const entry = process.argv[1];
  return Boolean(entry && (url === pathToFileURL(entry).href || url === attempt(() => pathToFileURL(realpathSync(entry)).href)));
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] !== '--machine' || !labelOk(args[1]) ||
      !(args.length === 2 || (args.length === 4 && args[2] === '--path' && args[3]))) {
    console.error('usage: node tools/health.mjs --machine LABEL [--path PATH]');
    process.exitCode = 2;
  } else console.log(JSON.stringify(collect(args[1], args[3])));
}
