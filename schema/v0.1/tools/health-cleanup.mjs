// Internal to health-gate. The working directory and descriptor 3 must name the same scratch directory.
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function run(program, args) {
  const child = spawnSync(program, args, { stdio: 'ignore', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
  if (child.status !== 0) throw Error('Scratch cleanup incomplete');
}

// find -execdir supplies one entry relative to its containing directory.
// Restore owner access only to directories on the same device. Leave files and their hard links alone.
function repairDirectory(name, device) {
  const stat = lstatSync(name, { bigint: true });
  if (!stat.isDirectory() || stat.dev !== device) throw Error('Directory changed');
  if (process.platform === 'darwin') {
    // Address the observed directory by file ID even if its name is replaced.
    // BSD chmod -h also excludes link targets. An unavailable file ID fails closed.
    const reference = `/.vol/${stat.dev}/${stat.ino}`;
    const target = lstatSync(reference, { bigint: true });
    if (!target.isDirectory() || target.dev !== device || target.ino !== stat.ino) throw Error('Directory changed');
    run('/bin/chmod', ['-h', 'u+rwx', reference]);
  } else if (process.platform === 'linux') {
    // O_PATH can pin a mode-000 directory. The kernel applies the final change to that descriptor.
    const O_PATH = 0o10000000;
    const fd = openSync(name, O_PATH | constants.O_NOFOLLOW | constants.O_DIRECTORY);
    try {
      const pinned = fstatSync(fd, { bigint: true });
      if (pinned.dev !== device || pinned.ino !== stat.ino) throw Error('Directory changed');
      chmodSync(`/proc/self/fd/${fd}`, Number(pinned.mode & 0o7777n) | 0o700);
    } finally { closeSync(fd); }
  } else throw Error('Unsupported platform');
}

try {
  if (process.argv[2] === '--repair-directory') {
    repairDirectory(process.argv[4], BigInt(process.argv[3]));
  } else {
    const owned = fstatSync(3, { bigint: true });
    const here = statSync('.', { bigint: true });
    if (!owned.isDirectory() || owned.dev !== here.dev || owned.ino !== here.ino) throw Error('Scratch changed');
    const walk = ['-P', '.', '-xdev'];
    const helper = fileURLToPath(import.meta.url);
    run('/usr/bin/find', [...walk, '-type', 'd', '!', '-perm', '-0700', '-execdir',
      process.execPath, helper, '--repair-directory', String(owned.dev), '{}', ';']);
    run('/usr/bin/find', [...walk, '-mindepth', '1', '-delete']);
  }
} catch {
  process.exitCode = 1;
}
