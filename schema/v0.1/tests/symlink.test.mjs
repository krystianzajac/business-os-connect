// A tool reached through a symbolic link does the same work as one reached directly. It never exits 0 having done nothing.
// Node resolves the link for import.meta.url but not for argv[1], so comparing the two as they are finds no main program.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tempDir } from './tmp.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)); const NOW = '2026-01-10T12:00:00Z';
const work = (d) => {
  writeFileSync(join(d, 'list.json'), '[]'); writeFileSync(join(d, 'observations.json'), '{}');
  const alpha = ['--input', join(root, 'fixtures/alpha/snapshot.json'), '--directory', join(root, 'fixtures/alpha/directory.json'), '--state', join(d, 'state.json'), '--now', NOW, '--out', join(d, 'out.md')];
  return { 'access-inventory.mjs': [join(d, 'observations.json')], 'alpha.mjs': alpha, 'roadmap.mjs': ['check', join(d, 'list.json'), '--now', NOW], 'schedule.mjs': ['assess', join(d, 'list.json'), join(d, 'list.json'), '--now', NOW, '--json'] };
};
const run = (tools, name) => {
  const d = tempDir('symlink-work-'); const r = spawnSync(process.execPath, [join(tools, name), ...work(d)[name]], { encoding: 'utf8', cwd: root });
  let out = null; if (name === 'alpha.mjs') try { out = readFileSync(join(d, 'out.md'), 'utf8'); } catch { /* it wrote nothing */ }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr.replaceAll(d, 'D'), out };
};

for (const name of Object.keys(work(tempDir('symlink-names-')))) {
  test(`${name} through a linked folder, and as a linked file, does what it does directly`, () => {
    const d = tempDir('symlink-'); const folder = join(d, 'tools'); symlinkSync(join(root, 'tools'), folder);
    const file = tempDir('symlink-file-'); symlinkSync(join(root, 'tools', name), join(file, name));
    const direct = run(join(root, 'tools'), name);
    assert.ok(direct.stdout || direct.stderr, 'the direct run says something, so a silent one can be told apart');
    assert.deepEqual(run(folder, name), direct); assert.deepEqual(run(file, name), direct);
  });
}

test('no tool compares argv[1] with its own address without resolving the link', () => {
  // commit.mjs is fixed with its settle command (PR 17). Remove it from this list when that has merged.
  const later = ['commit.mjs'];
  const bad = readdirSync(join(root, 'tools')).filter((f) => f.endsWith('.mjs') && !later.includes(f) && /pathToFileURL\(process\.argv\[1\]\)/.test(readFileSync(join(root, 'tools', f), 'utf8')));
  assert.deepEqual(bad, []);
});
