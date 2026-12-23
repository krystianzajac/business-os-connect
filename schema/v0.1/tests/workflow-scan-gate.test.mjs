// The required `schema` job must judge the schema tests and the secret scan, and pass only when both succeeded.
// Only `schema` and `recipe` are required checks, so a failing `secret-scan` blocks the merge only if `schema` needs it, still runs
// when a job fails (`if: always()`; otherwise GitHub skips it and a skipped required job counts as passed) and passes only when every
// result is exactly `success`. The long work lives in the separate `schema-tests` job, which has no `always()` and can be cancelled.
// Offline. The workflow is read as text, only its executable parts (a comment that mentions a result changes nothing), and the
// committed guard script itself is run against every result value. Each rule has a test that removes or weakens it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const workflow = readFileSync(fileURLToPath(new URL('../../../.github/workflows/test.yml', import.meta.url)), 'utf8');
const VERDICT = 'schema', WORK = 'schema-tests', SCAN = 'secret-scan';
const BAD = ['failure', 'cancelled', 'skipped', '', 'timed_out'];
const indentOf = (l) => l.length - l.trimStart().length;

// The lines without comments. Inside a `run: |` script every line stays: the shell and the expression evaluator read it as written.
export function executable(text) {
  const out = []; let over = null;
  for (let line of text.split('\n')) {
    if (over !== null) {
      if (line.trim() === '' || indentOf(line) > over) { out.push(line); continue; }
      over = null;
    }
    if (line.trim().startsWith('#')) continue;
    line = line.replace(/\s+#.*$/, '');
    out.push(line);
    if (/^\s*(- )?run: [|>][-+]?$/.test(line)) over = indentOf(line) + (line.trimStart().startsWith('- ') ? 2 : 0);
  }
  return out;
}

export function jobLines(lines, name) {
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0) return null;
  const out = [];
  for (const l of lines.slice(start + 1)) { if (l.trim() && indentOf(l) <= 2) break; out.push(l); }
  return out;
}

export function guardScript(job) {
  const i = job.findIndex((l) => /^ {8}run: \|$/.test(l));
  if (i < 0) return null;
  const body = [];
  for (const l of job.slice(i + 1)) { if (l.trim() && indentOf(l) < 10) break; body.push(l); }
  return body.map((l) => l.slice(10)).join('\n').replace(/^\n+|\n+$/g, '') + '\n';
}

const runGuard = (script, env) => spawnSync('bash', ['-e', '-c', script], { env: { PATH: '/usr/bin:/bin', ...env } }).status;
const mappings = (job) => [...job.join('\n').matchAll(/^ {10}([A-Z_]+): \$\{\{ needs\.([a-z-]+)\.result \}\}$/gm)].map((m) => [m[1], m[2]]);

// Returns a list of problems; empty means the gate is intact.
export function gateProblems(text) {
  const lines = executable(text); const problems = [];
  const job = jobLines(lines, VERDICT);
  if (!job) return [`no job named ${VERDICT}`];
  const top = job.filter((l) => indentOf(l) === 4).map((l) => l.trim());
  const needsLine = top.map((l) => l.match(/^needs: \[(.*)\]$/)).find(Boolean);
  const needed = needsLine ? needsLine[1].split(',').map((s) => s.trim()).sort() : [];
  if (JSON.stringify(needed) !== JSON.stringify([SCAN, WORK].sort())) problems.push(`${VERDICT} does not need exactly ${WORK} and ${SCAN}: ${needed}`);
  if (!top.includes('if: always()')) problems.push(`${VERDICT} does not have if: always()`);
  if (!top.includes('timeout-minutes: 5')) problems.push(`${VERDICT} does not have a 5-minute limit`);
  if (job.some((l) => l.includes('uses:'))) problems.push(`${VERDICT} runs an action or checks out the repository`);
  const mapped = mappings(job);
  if (JSON.stringify(mapped.map((m) => m[1]).sort()) !== JSON.stringify(needed) || new Set(mapped.map((m) => m[0])).size !== mapped.length) problems.push("each needed job's result must reach the script through its own env variable");
  if ((job.join('\n').match(/needs\./g) || []).length !== mapped.length) problems.push('a result is used outside an env mapping');
  const script = guardScript(job);
  if (script === null) problems.push(`${VERDICT} has no run script`);
  else {
    if (script.includes('${{')) problems.push('an expression is placed in the script');
    const names = mapped.map((m) => m[0]); const ok = Object.fromEntries(names.map((n) => [n, 'success']));
    if (runGuard(script, ok) !== 0) problems.push('the guard fails when every result is success');
    for (const n of names) for (const bad of BAD) if (runGuard(script, { ...ok, [n]: bad }) === 0) problems.push(`the guard passes when ${n} is '${bad}'`);
  }
  const work = jobLines(lines, WORK);
  if (!work || !work.some((l) => l.includes('actions/checkout'))) problems.push(`the work job ${WORK} is missing or does not check out`);
  else {
    if (work.some((l) => indentOf(l) === 4 && /^(if|continue-on-error):/.test(l.trim()))) problems.push(`${WORK} is conditional or may fail silently`);
    if (work.join('\n').includes('always()')) problems.push(`${WORK} uses always() and could not be cancelled`);
  }
  const scan = jobLines(lines, SCAN);
  if (!scan || scan.some((l) => indentOf(l) === 4 && l.trim().startsWith('if:'))) problems.push(`${SCAN} is missing or conditional`);
  if (lines.join('\n').split('always()').length - 1 !== 1) problems.push('always() must appear exactly once, on the verdict job');
  return problems;
}

const without = (needle, replacement = '') => { assert.ok(workflow.includes(needle), `fixture drift: ${needle}`); return workflow.replace(needle, replacement); };
const objects = (text, re) => { const p = gateProblems(text); assert.ok(p.some((x) => re.test(x)), `expected ${re} in ${JSON.stringify(p)}`); };

test('the workflow as committed passes the gate rules', () => assert.deepEqual(gateProblems(workflow), []));

test('a comment that mentions a result is not executable', () => {
  for (const c of ['  # needs.secret-scan.result is read by schema\n', '      # SCAN: ${{ needs.secret-scan.result }}\n', '  # if: always()\n']) assert.deepEqual(gateProblems(workflow + c), [], c);
  assert.deepEqual(gateProblems(without('    timeout-minutes: 5\n', '    timeout-minutes: 5  # needs.schema-tests.result always()\n')), []);
});

test('the guard script passes only when every result is success', () => {
  const job = jobLines(executable(workflow), VERDICT); const script = guardScript(job); const names = mappings(job).map((m) => m[0]);
  assert.deepEqual([...names].sort(), ['SCAN', 'TESTS']);
  const ok = Object.fromEntries(names.map((n) => [n, 'success']));
  assert.equal(runGuard(script, ok), 0);
  for (const n of names) for (const bad of BAD) assert.notEqual(runGuard(script, { ...ok, [n]: bad }), 0, `${n}=${bad}`);
});

test('removing the scan dependency is caught', () => objects(without('needs: [schema-tests, secret-scan]', 'needs: [schema-tests]'), /does not need exactly/));
test('removing the work dependency is caught', () => objects(without('needs: [schema-tests, secret-scan]', 'needs: [secret-scan]'), /does not need exactly/));
test('removing always() is caught', () => objects(without('    if: always()\n'), /always/));
test('another condition is caught', () => objects(without('if: always()', 'if: success()'), /always/));
test('always() on the work job is caught', () => objects(without('  schema-tests:\n', '  schema-tests:\n    if: always()\n'), /always/));
test('a longer limit is caught', () => objects(without('timeout-minutes: 5', 'timeout-minutes: 20'), /5-minute/));
test('a checkout in the verdict is caught', () => objects(without('      - name: Require every result to be success\n', '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n      - name: Require every result to be success\n'), /checks out/));
test('dropping a result from the script is caught', () => {
  objects(without(' && test "$SCAN" = success'), /SCAN is/);
  objects(without('test "$TESTS" = success && '), /TESTS is/);
});
test('comparing with anything but success is caught', () => {
  for (const other of ['failure', 'skipped', 'cancelled']) {
    assert.notDeepEqual(gateProblems(without('"$SCAN" = success', `"$SCAN" = ${other}`)), []);
    assert.notDeepEqual(gateProblems(without('"$TESTS" = success', `"$TESTS" != ${other}`)), []);
  }
});
test('or instead of and is caught', () => objects(without(' && test "$SCAN"', ' || test "$SCAN"'), /the guard passes when/));
test('a negated comparison is caught', () => objects(without('"$SCAN" = success', '"$SCAN" != success'), /the guard/));
test('an expression in the script is caught', () => objects(without('test "$SCAN" = success', 'test "${{ needs.secret-scan.result }}" = success'), /expression is placed in the script|outside an env mapping/));
test('a result that skips env is caught', () => objects(without('SCAN: ${{ needs.secret-scan.result }}', 'SCAN: success'), /env variable/));
test('mapping the wrong job is caught', () => objects(without('SCAN: ${{ needs.secret-scan.result }}', 'SCAN: ${{ needs.schema-tests.result }}'), /env variable/));
test('a guard that always passes is caught', () => objects(without('test "$TESTS" = success && test "$SCAN" = success', 'true'), /the guard passes when/));
test('a conditional work job is caught', () => objects(without('  schema-tests:\n', '  schema-tests:\n    continue-on-error: true\n'), /conditional or may fail/));
test('a missing work job is caught', () => objects(without('  schema-tests:\n', '  schema-old:\n'), /missing|does not need/));
test('a conditional scan is caught', () => objects(without('  secret-scan:\n', '  secret-scan:\n    if: false\n'), /conditional/));
