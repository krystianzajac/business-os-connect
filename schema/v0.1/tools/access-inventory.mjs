// Read-only access inventory. Pure function over observations.
// Honesty rule: a check the identity cannot read is UNKNOWN_NOT_OBSERVABLE, never "none".
// Secret values are never collected: only counts, flags and permission levels appear in data.
//
//   node tools/access-inventory.mjs OBSERVATIONS.json [--expected '{"contents":"read"}'] [--repos a/b,c/d] [--json]
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const LEVEL = { none: 0, read: 1, write: 2, admin: 3 };
const level = (v) => (v in LEVEL ? LEVEL[v] : 0);
const NEEDS = 'needs an owner or admin read';

/** observations: [{ subject, check, status: 'ok'|'denied'|'error', data }] -> { findings, summary } */
export function inventory(observations, { expectedPermissions, repos } = {}) {
  const wanted = Array.isArray(repos) && repos.length ? new Set(repos) : null;
  const inScope = (observations || []).filter((o) => o && (!wanted || !String(o.subject).startsWith('repo:') || wanted.has(String(o.subject).slice(5))));
  const findings = [];
  let ok = 0; let denied = 0; let errors = 0;
  for (const o of inScope) {
    const base = { subject: o.subject, check: o.check };
    if (o.status === 'ok') {
      ok++;
      findings.push({ class: 'observed', ...base, facts: o.data ?? null });
      if (o.check === 'branch_protection' && o.data && o.data.protected === false) {
        findings.push({ class: 'unprotected', ...base, detail: `default branch ${o.data.branch || ''}`.trim() + ' is not protected' });
      }
      if (o.check === 'app_permissions' && expectedPermissions && o.data && typeof o.data === 'object') {
        for (const [perm, actual] of Object.entries(o.data)) {
          const allowed = expectedPermissions[perm] ?? 'none';
          if (level(actual) > level(allowed)) findings.push({ class: 'excessive', ...base, permission: perm, actual, allowed });
        }
      }
    } else if (o.status === 'denied') {
      denied++;
      findings.push({ class: 'UNKNOWN_NOT_OBSERVABLE', ...base, detail: `HTTP 403: ${NEEDS}` });
    } else {
      errors++;
      findings.push({ class: 'error', ...base, detail: String((o.data && o.data.message) || 'read failed') });
    }
  }
  // A listed repository with no observations at all is not "clean": it was never looked at.
  if (wanted) {
    const seen = new Set(inScope.map((o) => o.subject));
    for (const r of wanted) if (!seen.has(`repo:${r}`)) { denied++; findings.push({ class: 'UNKNOWN_NOT_OBSERVABLE', subject: `repo:${r}`, check: 'all', detail: `no observation recorded: ${NEEDS}` }); }
  }
  const total = ok + denied + errors;
  const count = (c) => findings.filter((f) => f.class === c).length;
  const coverage = `${ok} of ${total} checks observable`;
  return { findings, summary: { checks_total: total, checks_observable: ok, not_observable: denied, errors, excessive: count('excessive'), unprotected: count('unprotected'), coverage,
    caveat: denied + errors > 0 ? 'Not a complete inventory: unobservable checks are unknown, not none.' : 'All requested checks were observable.' } };
}

export function renderMarkdown(r) {
  const L = ['# Access inventory', '', `Coverage: ${r.summary.coverage}. ${r.summary.caveat}`, ''];
  const sect = (title, cls, fmt) => {
    const items = r.findings.filter((f) => f.class === cls);
    if (!items.length) return;
    L.push(`## ${title} (${items.length})`, '', ...items.map(fmt), '');
  };
  sect('Excessive', 'excessive', (f) => `- ${f.subject} ${f.permission}: ${f.actual} (allowed: ${f.allowed})`);
  sect('Unprotected', 'unprotected', (f) => `- ${f.subject}: ${f.detail}`);
  sect('UNKNOWN_NOT_OBSERVABLE', 'UNKNOWN_NOT_OBSERVABLE', (f) => `- ${f.subject} ${f.check}: ${f.detail}`);
  sect('Errors', 'error', (f) => `- ${f.subject} ${f.check}: ${f.detail}`);
  sect('Observed', 'observed', (f) => `- ${f.subject} ${f.check}: ${JSON.stringify(f.facts)}`);
  return L.join('\n');
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const file = argv[0];
  if (!file || file.startsWith('--')) { console.error('usage: access-inventory.mjs OBSERVATIONS.json [--expected JSON] [--repos a/b,c/d] [--json]'); process.exit(2); }
  const observations = JSON.parse(readFileSync(file === '-' ? 0 : file, 'utf8'));
  const r = inventory(observations, { expectedPermissions: opt('expected') ? JSON.parse(opt('expected')) : undefined, repos: opt('repos') ? opt('repos').split(',') : undefined });
  console.log(argv.includes('--json') ? JSON.stringify(r, null, 2) : renderMarkdown(r));
}
