import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tempDir } from './tmp.mjs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { inventory, renderMarkdown } from '../tools/access-inventory.mjs';

const S = 'repo:example-owner/example-repo';
const ok = (check, data, subject = S) => ({ subject, check, status: 'ok', data });
const denied = (check, subject = S) => ({ subject, check, status: 'denied', data: null });
const cls = (r, c) => r.findings.filter((f) => f.class === c);

test('all observable and fine', () => {
  const r = inventory([ok('repo', { default_branch: 'main', visibility: 'private' }), ok('branch_protection', { branch: 'main', protected: true }), ok('app_permissions', { contents: 'read' }, 'app')],
    { expectedPermissions: { contents: 'read' } });
  assert.equal(cls(r, 'observed').length, 3);
  for (const c of ['excessive', 'unprotected', 'UNKNOWN_NOT_OBSERVABLE', 'error']) assert.equal(cls(r, c).length, 0);
  assert.equal(r.summary.coverage, '3 of 3 checks observable');
});

test('403 on hooks is UNKNOWN_NOT_OBSERVABLE, never none', () => {
  const r = inventory([ok('repo', { default_branch: 'main' }), denied('hooks')]);
  const u = cls(r, 'UNKNOWN_NOT_OBSERVABLE');
  assert.equal(u.length, 1);
  assert.match(u[0].detail, /needs an owner or admin read/);
  assert.equal(cls(r, 'observed').some((f) => f.check === 'hooks'), false);
  assert.match(r.summary.caveat, /unknown, not none/);
  assert.match(renderMarkdown(r), /UNKNOWN_NOT_OBSERVABLE/);
});

test('excessive permission flagged against the allowlist', () => {
  const r = inventory([ok('app_permissions', { contents: 'write', issues: 'write', metadata: 'read' }, 'app')], { expectedPermissions: { contents: 'read', issues: 'write', metadata: 'read' } });
  const e = cls(r, 'excessive');
  assert.deepEqual(e.map((f) => [f.permission, f.actual, f.allowed]), [['contents', 'write', 'read']]);
});

test('unprotected default branch flagged; unlisted repos are unknown, not clean', () => {
  const r = inventory([ok('branch_protection', { branch: 'main', protected: false })], { repos: ['example-owner/example-repo', 'example-owner/other'] });
  assert.equal(cls(r, 'unprotected').length, 1);
  assert.equal(cls(r, 'UNKNOWN_NOT_OBSERVABLE')[0].subject, 'repo:example-owner/other');
});

test('coverage line counts denied and errors against the total', () => {
  const r = inventory([ok('repo', {}), ok('rulesets', { count: 0 }), denied('hooks'), denied('deploy_keys'), { subject: S, check: 'collaborators', status: 'error', data: { message: 'boom' } }]);
  assert.equal(r.summary.coverage, '2 of 5 checks observable');
  assert.equal(cls(r, 'error').length, 1);
});

test('shell script with a fake broker reports denied checks as UNKNOWN_NOT_OBSERVABLE', () => {
  const dir = tempDir('access-');
  const broker = join(dir, 'broker');
  writeFileSync(broker, `#!/usr/bin/env bash
if [ "$1" = status ]; then echo '{"permissions":{"contents":"write"}}'; exit 0; fi
case "$2" in
  /installation/repositories*) echo '{"repositories":[{"name":"example-repo","owner":{"login":"example-owner"}}]}' ;;
  /repos/example-owner/example-repo) echo '{"default_branch":"main","visibility":"private","private":true}' ;;
  /repos/example-owner/example-repo/branches/main) echo '{"name":"main","protected":false}' ;;
  /repos/example-owner/example-repo/rulesets) echo '[]' ;;
  *) echo "HTTP 403: Resource not accessible by integration" >&2; exit 1 ;;
esac
`);
  chmodSync(broker, 0o755);
  const sh = join(dirname(fileURLToPath(import.meta.url)), '../tools/access-inventory-github.sh');
  const p = spawnSync('bash', [sh, 'example-owner', '--json'], { encoding: 'utf8', env: { ...process.env, ABOS_GH_BROKER: broker, ABOS_EXPECTED_PERMISSIONS: '{"contents":"read"}' } });
  assert.equal(p.status, 0, p.stderr);
  const r = JSON.parse(p.stdout);
  const unknown = r.findings.filter((f) => f.class === 'UNKNOWN_NOT_OBSERVABLE').map((f) => f.check).sort();
  assert.deepEqual(unknown, ['collaborators', 'deploy_keys', 'hooks']);
  assert.equal(r.findings.some((f) => f.class === 'observed' && ['hooks', 'deploy_keys', 'collaborators'].includes(f.check)), false);
  assert.equal(r.findings.filter((f) => f.class === 'unprotected').length, 1);
  assert.equal(r.findings.filter((f) => f.class === 'excessive').length, 1);
  assert.equal(r.summary.coverage, '4 of 7 checks observable');
});
