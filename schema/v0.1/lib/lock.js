// One writer at a time for a file: a lock folder beside it (FILE.lock) holding the owner's pid. No dependencies.
// A lock is never taken over automatically: two writers could both remove the same stale lock and one would delete the other's.
// A lock whose owner has gone is reported as stale, naming the folder, for one coordinated removal.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The pid recorded in a lock, and whether that process has gone; null pid when none is readable yet. */
function owner(lock) {
  let pid = null;
  try { pid = Number(readFileSync(join(lock, 'pid'), 'utf8')); } catch { return { pid: null, gone: false }; }
  if (!Number.isSafeInteger(pid) || pid <= 0) return { pid: null, gone: false };
  try { process.kill(pid, 0); return { pid, gone: false }; } catch (e) { return { pid, gone: e.code === 'ESRCH' }; }
}

/** Runs fn while holding FILE.lock and returns what it returns. Throws `busy` when the lock is held, a stale-lock error when
 * its owner has gone, and any other error as it is (a missing folder is not a busy one). */
export function withLock(file, fn, busy = `${file} is being written by another process`) {
  const lock = `${file}.lock`;
  try { mkdirSync(lock); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const o = owner(lock);
    if (o.gone) {
      let age = '?'; try { age = Math.max(0, Math.round((Date.now() - statSync(lock).mtimeMs) / 1000)); } catch { /* gone meanwhile */ }
      throw Object.assign(new Error(`stale lock ${lock} (pid ${o.pid}, age ${age}s): its owner has gone; remove it only if that pid is not running, then retry`), { code: 'ESTALELOCK' });
    }
    throw new Error(busy);
  }
  try { writeFileSync(join(lock, 'pid'), String(process.pid)); return fn(); } finally { rmSync(lock, { recursive: true, force: true }); }
}
