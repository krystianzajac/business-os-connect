// `schema` is a required check, `secret-scan` is not, so the `schema` job must fail unless the schema tests and the scan both succeeded.
// That job is short and rarely changes, so its text is compared exactly: any edit to it, a comment included, fails here until this file
// is changed too. Nothing is parsed. The rest of the workflow may change freely, except that no other job or step may carry `if` or
// `continue-on-error`: with either, a scan that failed or never ran could be reported as a success.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const workflow = readFileSync(fileURLToPath(new URL('../../../.github/workflows/test.yml', import.meta.url)), 'utf8');
const GUARD = [
  'echo "schema tests: $TESTS, secret scan: $SCAN"',
  'test "$TESTS" = success && test "$SCAN" = success',
];
const VERDICT = `  schema:
    needs: [schema-tests, secret-scan]
    if: always()
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    steps:
      - name: Require every result to be success
        env:
          TESTS: \${{ needs.schema-tests.result }}
          SCAN: \${{ needs.secret-scan.result }}
        run: |
${GUARD.map((l) => `          ${l}\n`).join('')}`;

function problems(text) {
  const out = [], lines = text.split('\n'), starts = (re) => lines.flatMap((l, i) => (re.test(l) ? [i] : []));
  for (const job of ['schema-tests', 'secret-scan', 'schema'])
    if (starts(new RegExp(`^  ["']?${job}["']?\\s*:`)).length !== 1 || !lines.includes(`  ${job}:`)) out.push(`job ${job} is not there exactly once`);
  const from = lines.indexOf('  schema:');
  let to = from + 1;
  while (from >= 0 && to < lines.length && (!lines[to].trim() || /^ {3,}/.test(lines[to]))) to++;
  const block = lines.slice(from, to).join('\n').trimEnd() + '\n';
  if (from < 0 || block !== VERDICT) out.push('the verdict job is not the exact text in this test');
  const rest = [...lines.slice(0, Math.max(from, 0)), ...lines.slice(to)];
  if (rest.some((l) => /^\s*(- )?["']?(if|continue-on-error)["']?\s*:/.test(l))) out.push('another job or step has if or continue-on-error');
  return out;
}
const guard = (env) => spawnSync('bash', ['-e', '-c', GUARD.join('\n')], { env: { PATH: process.env.PATH, ...env } }).status;

test('the committed workflow passes', () => assert.deepEqual(problems(workflow), []));

test('the guard passes only when both results are success', () => {
  const values = ['success', 'failure', 'cancelled', 'skipped', '', 'timed_out'];
  for (const TESTS of values) for (const SCAN of values)
    assert.equal(guard({ TESTS, SCAN }) === 0, TESTS === 'success' && SCAN === 'success', `${TESTS}/${SCAN}`);
  assert.notEqual(guard({ TESTS: 'success' }), 0);
});

test('every line of the verdict job matters: removed, commented out, repeated or followed by an extra line', () => {
  const lines = VERDICT.trimEnd().split('\n');
  for (const [i, line] of lines.entries())
    for (const changed of [[], [`#${line}`], [line, line], [line, '        continue-on-error: true']]) {
      const text = workflow.replace(VERDICT, () => [...lines.slice(0, i), ...changed, ...lines.slice(i + 1)].join('\n') + '\n');
      assert.notEqual(text, workflow);
      assert.notDeepEqual(problems(text), [], `${line} -> ${JSON.stringify(changed)}`);
    }
});

test('swapped results, a weaker condition and a weaker guard are caught', () => {
  const swap = VERDICT.replace('schema-tests.result', 'X').replace('secret-scan.result', 'schema-tests.result').replace('X', 'secret-scan.result');
  for (const bad of [swap, VERDICT.replace('always()', 'success()'), VERDICT.replace('always()', '${{ !cancelled() }}'), VERDICT.replace(' && ', ' || '),
    VERDICT.replace('"$SCAN" = success', '"$SCAN" != failure'), VERDICT.replace(', secret-scan]', ']')]) {
    assert.notEqual(bad, VERDICT);
    assert.notDeepEqual(problems(workflow.replace(VERDICT, () => bad)), []);
  }
});

test('a scan or test job that can be skipped or can hide its failure is caught, and so is a second job of the same name', () => {
  for (const job of ['schema-tests', 'secret-scan']) {
    for (const extra of ['    if: false', '    continue-on-error: true', '    "if": false', "    'continue-on-error' : true"])
      assert.notDeepEqual(problems(workflow.replace(`  ${job}:\n`, `  ${job}:\n${extra}\n`)), [], `${job} ${extra}`);
    assert.notDeepEqual(problems(workflow.replace(`  ${job}:\n`, `  ${job}-old:\n`)), []);
  }
  assert.notDeepEqual(problems(workflow.replace(/( {6}- name: Scan commits and files\n)/, '$1        continue-on-error: true\n')), []);
  assert.notDeepEqual(problems(`${workflow}\n${VERDICT.replace('always()', 'false')}`), []);
});

test('comments outside the verdict job change nothing', () => {
  for (const text of [`# always() and needs.secret-scan.result\n${workflow}`, `${workflow}\n# if: always()\n`,
    workflow.replace('npm test\n', '# always(), continue-on-error: true\n          npm test\n')]) {
    assert.notEqual(text, workflow);
    assert.deepEqual(problems(text), []);
  }
});
