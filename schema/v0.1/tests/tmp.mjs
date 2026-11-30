// One folder per test process, removed when it ends: pass, failure, uncaught error or a stop signal.
// A removal that fails is reported and fails the run: something a test started is probably still writing there. No retries.
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let root = null;
const clean = () => {
  if (!root) return;
  const dir = root; root = null; let why = null;
  try { rmSync(dir, { recursive: true, force: true }); if (existsSync(dir)) why = 'it came back'; } catch (e) { why = `${e.code || e.message}`; }
  if (why) { process.stderr.write(`tmp.mjs: ${dir} was not removed (${why}): is a process still writing to it?\n`); if (!process.exitCode) process.exitCode = 1; }
};
process.on('exit', clean);
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => process.exit(1)); // the exit handler cleans

// Git's automatic maintenance runs on in the background after its command ends, so it is off for every process that inherits
// this environment. Added after what the parent set; GIT_CONFIG_PARAMETERS would override it, so that goes.
delete process.env.GIT_CONFIG_PARAMETERS;
let n = /^\d+$/.test(process.env.GIT_CONFIG_COUNT || '') ? Number(process.env.GIT_CONFIG_COUNT) : 0;
for (const [k, v] of [['maintenance.auto', 'false'], ['gc.auto', '0'], ['maintenance.autoDetach', 'false'], ['gc.autoDetach', 'false']]) { process.env[`GIT_CONFIG_KEY_${n}`] = k; process.env[`GIT_CONFIG_VALUE_${n}`] = v; n += 1; }
process.env.GIT_CONFIG_COUNT = String(n);

/** A new folder for one test. Child processes get it as TMPDIR too, so what they make goes with it. */
export function tempDir(prefix = 't-') {
  if (!root) { root = realpathSync(mkdtempSync(join(tmpdir(), 'connect-test-'))); process.env.TMPDIR = root; }
  return mkdtempSync(join(root, prefix));
}
