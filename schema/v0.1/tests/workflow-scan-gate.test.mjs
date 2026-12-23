// The required `schema` job must judge the schema tests and the secret scan, and pass only when both succeeded.
// Only `schema` and `recipe` are required checks, so a failing `secret-scan` blocks the merge only if `schema` needs it, still runs
// when a job fails (`if: always()`; otherwise GitHub skips it and a skipped required job counts as passed) and passes only when every
// result is exactly `success`. The long work lives in the separate `schema-tests` job, which has no `always()` and can be cancelled.
// Offline. The workflow is parsed into its fields, so a comment, in YAML or in a shell script, changes nothing, and the committed
// guard script itself is run against every result value. Each rule has a test that removes or weakens it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const workflow = readFileSync(fileURLToPath(new URL('../../../.github/workflows/test.yml', import.meta.url)), 'utf8');
const VERDICT = 'schema', WORK = 'schema-tests', SCAN = 'secret-scan';
const BAD = ['failure', 'cancelled', 'skipped', '', 'timed_out'];
const indentOf = (l) => l.length - l.trimStart().length;
const blank = (l) => !l.trim() || l.trim().startsWith('#');
const scalar = (v) => {
  v = v.replace(/\s+#.*$/, '').trim();
  return v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1).split(',').map((x) => x.trim()).filter(Boolean) : v;
};

// A reader for the small YAML subset the workflows use: mappings, lists, flow lists, scalars and `|` blocks.
// Comments are dropped everywhere except inside a `|` block, where they are part of the script.
export function parseYaml(text) {
  const lines = text.split('\n');
  const skip = (i) => { while (i < lines.length && blank(lines[i])) i++; return i; };
  function block(i, indent) {
    i = skip(i);
    if (lines[i].trim().startsWith('- ')) {
      const out = [];
      while (i < lines.length && indentOf(lines[i]) === indent && lines[i].trim().startsWith('- ')) {
        lines[i] = ' '.repeat(indent + 2) + lines[i].trim().slice(2);
        let value;
        if (/^[A-Za-z0-9_.-]+:( |$)/.test(lines[i].trim())) [value, i] = block(i, indent + 2); else { value = scalar(lines[i].trim()); i++; }
        out.push(value); i = skip(i);
      }
      return [out, i];
    }
    const out = {};
    while (i < lines.length && indentOf(lines[i]) === indent && !lines[i].trim().startsWith('- ')) {
      const t = lines[i].trim(); const c = t.indexOf(':'); const key = t.slice(0, c); const rest = t.slice(c + 1).trim(); i++;
      if (rest[0] === '|' || rest[0] === '>') {
        const body = [];
        while (i < lines.length && (!lines[i].trim() || indentOf(lines[i]) > indent)) body.push(lines[i++]);
        const ind = Math.min(...body.filter((l) => l.trim()).map(indentOf));
        out[key] = body.map((l) => l.slice(ind)).join('\n').replace(/^\n+|\n+$/g, '') + '\n';
      } else if (rest && !rest.startsWith('#')) out[key] = scalar(rest);
      else {
        const n = skip(i);
        if (n < lines.length && indentOf(lines[n]) > indent) [out[key], i] = block(n, indentOf(lines[n])); else out[key] = '';
      }
      i = skip(i);
    }
    return [out, i];
  }
  return block(0, 0)[0];
}

const runGuard = (script, env) => spawnSync('bash', ['-e', '-c', script], { env: { PATH: '/usr/bin:/bin', ...env } }).status;
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

// Returns a list of problems; empty means the gate is intact.
export function gateProblems(text) {
  const jobs = parseYaml(text).jobs || {}; const problems = [];
  const job = jobs[VERDICT];
  if (!job || typeof job !== 'object') return [`no job named ${VERDICT}`];
  if (job.if !== 'always()') problems.push(`${VERDICT} if is not exactly always()`);
  if (!same(job.needs || [], [WORK, SCAN])) problems.push(`${VERDICT} does not need exactly ${WORK} and ${SCAN}`);
  if ('continue-on-error' in job) problems.push(`${VERDICT} sets continue-on-error`);
  if (job['timeout-minutes'] !== '5') problems.push(`${VERDICT} does not have a 5-minute limit`);
  const steps = job.steps || [];
  if (steps.length !== 1) problems.push(`${VERDICT} must have exactly one step, has ${steps.length}`);
  const step = steps[0] && typeof steps[0] === 'object' ? steps[0] : {};
  for (const bad of ['if', 'continue-on-error', 'uses']) if (bad in step) problems.push(`the ${VERDICT} step has ${bad}`);
  const env = step.env || {};
  const results = Object.values(env).map((v) => String(v).match(/^\$\{\{ needs\.([a-z-]+)\.result \}\}$/));
  if (!results.length || results.some((m) => !m) || !same(results.filter(Boolean).map((m) => m[1]), [WORK, SCAN])) problems.push("each needed job's result must reach the script through its own env variable");
  const script = step.run || '';
  if (!script) problems.push(`the ${VERDICT} step has no run script`);
  else {
    if (script.includes('${{')) problems.push('an expression is placed in the script');
    const names = Object.keys(env); const ok = Object.fromEntries(names.map((n) => [n, 'success']));
    if (runGuard(script, ok) !== 0) problems.push('the guard fails when every result is success');
    for (const n of names) for (const bad of BAD) if (runGuard(script, { ...ok, [n]: bad }) === 0) problems.push(`the guard passes when ${n} is '${bad}'`);
  }
  const work = jobs[WORK];
  if (!work || !(work.steps || []).some((s) => s && String(s.uses || '').includes('actions/checkout'))) problems.push(`the work job ${WORK} is missing or does not check out`);
  else if ('if' in work || 'continue-on-error' in work) problems.push(`${WORK} is conditional or may fail silently`);
  const scan = jobs[SCAN];
  if (!scan || 'if' in scan) problems.push(`${SCAN} is missing or conditional`);
  return problems;
}

const without = (needle, replacement = '') => { assert.ok(workflow.includes(needle), `fixture drift: ${needle}`); return workflow.replace(needle, replacement); };
const objects = (text, re) => { const p = gateProblems(text); assert.ok(p.some((x) => re.test(x)), `expected ${re} in ${JSON.stringify(p)}`); };
const STEP = '        env:\n          TESTS';

test('the workflow as committed passes the gate rules', () => assert.deepEqual(gateProblems(workflow), []));

test('a comment anywhere changes nothing', () => {
  const controls = {
    'yaml comment lines': workflow + '  # needs.secret-scan.result is read by schema\n  # if: always()\n',
    'trailing yaml comment': without('    timeout-minutes: 5\n', '    timeout-minutes: 5  # needs.schema-tests.result always()\n'),
    'shell comment in the guard': without('          echo "schema tests:', '          # always() is set on the job, not here\n          echo "schema tests:'),
    'shell comment in the work job': without('          npm ci --ignore-scripts', '          # always() would make this uncancellable\n          npm ci --ignore-scripts'),
    'comment in the env block': without('          SCAN: ${{ needs.secret-scan.result }}\n', '          # SCAN: ${{ needs.schema-tests.result }}\n          SCAN: ${{ needs.secret-scan.result }}\n'),
  };
  for (const [name, text] of Object.entries(controls)) assert.deepEqual(gateProblems(text), [], name);
});

test('the guard script passes only when every result is success', () => {
  const step = parseYaml(workflow).jobs[VERDICT].steps[0]; const names = Object.keys(step.env);
  assert.deepEqual([...names].sort(), ['SCAN', 'TESTS']);
  const ok = Object.fromEntries(names.map((n) => [n, 'success']));
  assert.equal(runGuard(step.run, ok), 0);
  for (const n of names) for (const bad of BAD) assert.notEqual(runGuard(step.run, { ...ok, [n]: bad }), 0, `${n}=${bad}`);
});

test('removing a dependency is caught', () => {
  objects(without('needs: [schema-tests, secret-scan]', 'needs: [schema-tests]'), /does not need exactly/);
  objects(without('needs: [schema-tests, secret-scan]', 'needs: [secret-scan]'), /does not need exactly/);
  objects(without('needs: [schema-tests, secret-scan]', 'needs: [schema-tests, secret-scan, extra]'), /does not need exactly/);
});
test('removing or changing always() is caught', () => {
  objects(without('    if: always()\n'), /not exactly always/);
  objects(without('if: always()', 'if: success()'), /not exactly always/);
  objects(without('if: always()', "if: always() && github.event_name != 'x'"), /not exactly always/);
});
test('always() on the work job is caught', () => objects(without('  schema-tests:\n', '  schema-tests:\n    if: always()\n'), /conditional/));
test('a longer limit is caught', () => objects(without('timeout-minutes: 5', 'timeout-minutes: 20'), /5-minute/));
test('a step-level if is caught', () => {
  objects(without(STEP, '        if: always()\n' + STEP), /step has if/);
  objects(without(STEP, '        if: false\n' + STEP), /step has if/);
});
test('continue-on-error on the step is caught', () => objects(without(STEP, '        continue-on-error: true\n' + STEP), /step has continue-on-error/));
test('continue-on-error on the job is caught', () => objects(without('    needs: [schema-tests, secret-scan]\n', '    needs: [schema-tests, secret-scan]\n    continue-on-error: true\n'), /sets continue-on-error/));
test('a second step is caught', () => {
  objects(workflow + '      - run: echo done\n', /exactly one step/);
  objects(without('      - name: Require every result', '      - run: echo first\n      - name: Require every result'), /exactly one step/);
});
test('a checkout in the verdict is caught', () => objects(without('      - name: Require every result to be success\n', '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n      - name: Require every result to be success\n'), /exactly one step/));
test('a swapped result is caught', () => objects(without('SCAN: ${{ needs.secret-scan.result }}', 'SCAN: ${{ needs.schema-tests.result }}'), /env variable/));
test('a missing result is caught', () => objects(without('          SCAN: ${{ needs.secret-scan.result }}\n'), /env variable|the guard/));
test('a result that skips env is caught', () => objects(without('SCAN: ${{ needs.secret-scan.result }}', 'SCAN: success'), /env variable/));
test('dropping a result from the script is caught', () => {
  objects(without(' && test "$SCAN" = success'), /the guard passes when SCAN/);
  objects(without('test "$TESTS" = success && '), /the guard passes when TESTS/);
});
test('comparing with anything but success is caught', () => {
  for (const other of ['failure', 'skipped', 'cancelled']) {
    assert.notDeepEqual(gateProblems(without('"$SCAN" = success', `"$SCAN" = ${other}`)), []);
    assert.notDeepEqual(gateProblems(without('"$TESTS" = success', `"$TESTS" != ${other}`)), []);
  }
});
test('or instead of and is caught', () => objects(without(' && test "$SCAN"', ' || test "$SCAN"'), /the guard passes when/));
test('a negated comparison is caught', () => objects(without('"$SCAN" = success', '"$SCAN" != success'), /the guard/));
test('an expression in the script is caught', () => objects(without('test "$SCAN" = success', 'test "${{ needs.secret-scan.result }}" = success'), /expression is placed in the script/));
test('a guard that always passes is caught', () => objects(without('test "$TESTS" = success && test "$SCAN" = success', 'true'), /the guard passes when/));
test('a conditional or silent work job is caught', () => objects(without('  schema-tests:\n', '  schema-tests:\n    continue-on-error: true\n'), /conditional or may fail/));
test('a missing work job is caught', () => objects(without('  schema-tests:\n', '  schema-old:\n'), /missing/));
test('a conditional scan is caught', () => objects(without('  secret-scan:\n', '  secret-scan:\n    if: false\n'), /conditional/));
