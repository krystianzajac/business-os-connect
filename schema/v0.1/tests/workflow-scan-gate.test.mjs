// The `schema` job is a required check; the secret scan is not, so `schema` must wait for the scan and fail unless it succeeded.
// Offline: reads .github/workflows/test.yml as text, so no YAML library is needed. Each rule has a test that removes or reverses it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const workflowPath = fileURLToPath(new URL('../../../.github/workflows/test.yml', import.meta.url));
const workflow = readFileSync(workflowPath, 'utf8');

const indentOf = (l) => l.length - l.trimStart().length;

// The lines of one job (2-space-indented key under `jobs:`), comments dropped.
function jobLines(text, name) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l === `  ${name}:`);
  if (start < 0) return null;
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() !== '' && indentOf(l) <= 2 && !l.trim().startsWith('#')) break;
    if (!l.trim().startsWith('#')) out.push(l);
  }
  return out;
}

// The first step of a job: the lines from its first `- ` (6 spaces) to the next one.
function firstStep(job) {
  const s = job.findIndex((l) => indentOf(l) === 6 && l.trim().startsWith('- '));
  if (s < 0) return null;
  let e = job.length;
  for (let i = s + 1; i < job.length; i++) if (indentOf(job[i]) === 6 && job[i].trim().startsWith('- ')) { e = i; break; }
  return job.slice(s, e);
}

// Returns a list of problems; empty means the gate is intact.
export function gateProblems(text) {
  const problems = [];
  const job = jobLines(text, 'schema');
  if (!job) return ['no job named schema'];
  const top = job.filter((l) => indentOf(l) === 4).map((l) => l.trim());
  if (!top.includes('needs: [secret-scan]')) problems.push('schema does not have needs: [secret-scan]');
  if (!top.includes('if: always()')) problems.push('schema does not have if: always()');
  const step = firstStep(job);
  if (!step) return [...problems, 'schema has no steps'];
  const body = step.join('\n');
  const env = body.match(/^ {10}([A-Z_]+): \$\{\{ needs\.secret-scan\.result \}\}$/m);
  if (!env) problems.push('first step does not take needs.secret-scan.result through env');
  const run = body.match(/^ {8}run: \|\n((?: {10}.*\n?)+)/m);
  if (!run) problems.push('first step has no run script');
  else {
    if (run[1].includes('${{')) problems.push('an expression is placed in the script');
    const v = env ? env[1] : 'SCAN_RESULT';
    const exact = new RegExp(`^\\s*if \\[ "\\$${v}" != "success" \\]; then\\n(?:.*\\n)*?\\s*exit 1\\n\\s*fi\\s*$`);
    if (!exact.test(run[1])) problems.push('the script does not fail unless the result is exactly success');
  }
  if (/^ {8}(if|continue-on-error):/m.test(body)) problems.push('the first step is conditional or may fail silently');
  const allResults = [...text.matchAll(/needs\.secret-scan\.result/g)].length;
  if (allResults !== 1) problems.push('the scan result is used in more places than the one guard step');
  return problems;
}

const without = (needle, replacement = '') => {
  assert.ok(workflow.includes(needle), `fixture drift: ${needle}`);
  return workflow.replace(needle, replacement);
};

test('the workflow as committed passes the gate rules', () => {
  assert.deepEqual(gateProblems(workflow), []);
});

test('removing needs: [secret-scan] is caught', () => {
  assert.match(gateProblems(without('    needs: [secret-scan]\n')).join('|'), /needs: \[secret-scan\]/);
});

test('removing if: always() is caught', () => {
  assert.match(gateProblems(without('    if: always()\n')).join('|'), /always/);
});

test('replacing if: always() with another condition is caught', () => {
  assert.match(gateProblems(without('if: always()', 'if: success()')).join('|'), /always/);
});

test('removing the guard step is caught', () => {
  const start = workflow.indexOf('      - name: Require a successful secret scan');
  const end = workflow.indexOf('      - uses: actions/checkout', start);
  assert.ok(start > 0 && end > start);
  assert.notDeepEqual(gateProblems(workflow.slice(0, start) + workflow.slice(end)), []);
});

test('comparing the result with anything but success is caught', () => {
  for (const other of ['failure', 'skipped', 'cancelled', '']) {
    assert.match(gateProblems(without('!= "success"', `!= "${other}"`)).join('|'), /exactly success/, other);
  }
});

test('reversing the comparison is caught', () => {
  assert.match(gateProblems(without('!= "success"', '= "success"')).join('|'), /exactly success/);
});

test('dropping the exit is caught', () => {
  assert.match(gateProblems(without('exit 1', 'true')).join('|'), /exactly success/);
});

test('putting the expression in the script instead of env is caught', () => {
  const t = without('"$SCAN_RESULT" != "success"', '"${{ needs.secret-scan.result }}" != "success"');
  const p = gateProblems(t).join('|');
  assert.match(p, /expression is placed in the script/);
});

test('making the guard step conditional or non-failing is caught', () => {
  assert.notDeepEqual(gateProblems(without('        env:\n          SCAN_RESULT', "        continue-on-error: true\n        env:\n          SCAN_RESULT")), []);
  assert.notDeepEqual(gateProblems(without('        env:\n          SCAN_RESULT', "        if: false\n        env:\n          SCAN_RESULT")), []);
});

test('moving the guard after another step is caught', () => {
  const start = workflow.indexOf('      - name: Require a successful secret scan');
  const end = workflow.indexOf('      - uses: actions/checkout', start);
  const guard = workflow.slice(start, end);
  const afterCheckout = workflow.indexOf('      - uses: actions/setup-node', end);
  const t = workflow.slice(0, start) + workflow.slice(end, afterCheckout) + guard + workflow.slice(afterCheckout);
  assert.notDeepEqual(gateProblems(t), []);
});
