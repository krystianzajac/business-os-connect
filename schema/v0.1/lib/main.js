// Was this file started as the program? Node resolves a symbolic link for import.meta.url but not for argv[1], so argv[1] is resolved here.
// With no program file (a module on standard input, or a name that is not a file) the caller is only importing: nothing runs.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function isMain(url) {
  try { return url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}
