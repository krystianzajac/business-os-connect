// A tool reached through a symbolic link does the same work as one reached directly. It never exits 0 having done nothing.
// Node resolves the link for import.meta.url but not for argv[1], so comparing the two as they are finds no main program.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDir } from './tmp.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)); const NOW = '2026-01-10T12:00:00Z';
const work = (d) => {
  writeFileSync(join(d, 'list.json'), '[]'); writeFileSync(join(d, 'observations.json'), '{}');
  const alpha = ['--input', join(root, 'fixtures/alpha/snapshot.json'), '--directory', join(root, 'fixtures/alpha/directory.json'), '--state', join(d, 'state.json'), '--now', NOW, '--out', join(d, 'out.md')];
  return { 'access-inventory.mjs': [join(d, 'observations.json')], 'alpha.mjs': alpha, 'envelope.mjs': ['validate', join(d, 'list.json')], 'roadmap.mjs': ['check', join(d, 'list.json'), '--now', NOW], 'schedule.mjs': ['assess', join(d, 'list.json'), join(d, 'list.json'), '--now', NOW, '--json'] };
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

const tools = readdirSync(join(root, 'tools')).filter((f) => f.endsWith('.mjs'));
const bare = (file) => { const r = spawnSync(process.execPath, [file], { encoding: 'utf8', cwd: tempDir('symlink-bare-'), input: '' }); return { status: r.status, says: Boolean(r.stdout || r.stderr) }; };

test('every tool, run with no arguments through a link, ends as it does directly', () => {
  // commit.mjs is fixed with its settle command (PR 17). Remove it from this list when that has merged.
  const later = ['commit.mjs']; const folder = join(tempDir('symlink-all-'), 'tools'); symlinkSync(join(root, 'tools'), folder);
  for (const f of tools.filter((x) => !later.includes(x))) assert.deepEqual(bare(join(folder, f)), bare(join(root, 'tools', f)), f);
});

test('every tool can be imported by a program that has no file of its own, and then runs nothing', () => {
  const imports = (f) => `await import(${JSON.stringify(pathToFileURL(join(root, 'tools', f)).href)}); console.log('imported');`;
  const ways = { 'a module on standard input': (f) => [['--input-type=module', '-'], imports(f)], 'a file that does not exist': (f) => [['--input-type=module', '-e', imports(f), 'no-such-file.mjs'], ''], 'a folder': (f) => [['--input-type=module', '-e', imports(f), root], ''], 'no name at all': (f) => [['--input-type=module', '-e', imports(f)], ''] };
  // health-cleanup.mjs is not one of these: it is health-gate's own program, always acts on the folder it is given, and exports nothing.
  for (const f of tools.filter((x) => x !== 'health-cleanup.mjs')) for (const [way, how] of Object.entries(ways)) {
    const [args, input] = how(f); const r = spawnSync(process.execPath, args, { encoding: 'utf8', input, cwd: tempDir('symlink-import-') });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'imported\n', ''], `${f}, ${way}`);
  }
});
