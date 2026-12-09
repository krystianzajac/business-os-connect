// One writer at a time for a file: a lock folder beside it (FILE.lock) holding the owner's pid. No dependencies.
// A lock whose owner has gone (a crash) is taken over; a lock with no pid yet is taken over only after a minute.
// Declared limit: two processes that find the same stale lock at the same instant can both take it over.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const GRACE_MS = 60e3;
function gone(lock) {
  let pid;
  try { pid = Number(readFileSync(join(lock, 'pid'), 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') return false;
    try { return Date.now() - statSync(lock).mtimeMs > GRACE_MS; } catch { return false; }
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
}

/** Runs fn while holding FILE.lock and returns what it returns. Throws `busy` when another live process holds it; any other error as it is. */
export function withLock(file, fn, busy = `${file} is being written by another process`) {
  const lock = `${file}.lock`;
  for (let tried = false; ; tried = true) {
    try { mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e; // a missing folder is not a busy one
      if (tried || !gone(lock)) throw new Error(busy);
      rmSync(lock, { recursive: true, force: true });
    }
  }
  try { writeFileSync(join(lock, 'pid'), String(process.pid)); return fn(); } finally { rmSync(lock, { recursive: true, force: true }); }
}
