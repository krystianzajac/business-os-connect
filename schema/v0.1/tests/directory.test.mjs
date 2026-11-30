import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { check, toAlpha } from '../tools/directory.mjs';
import { handle, STATUS } from '../tools/alpha.mjs';
const ex = JSON.parse(readFileSync(new URL('../fixtures/directory.example.json', import.meta.url), 'utf8'));

test('example directory is schema-valid and reports the shared transport', () => {
  const r = check(ex);
  assert.deepEqual(r.errors, []);
  assert.equal(r.shared.length, 1); assert.deepEqual(r.shared[0].principals.sort(), ['agent:example-architect', 'human:example-owner']);
  assert.ok(r.warnings.some((w) => /cannot be attributed/.test(w)));
});
test('schema rejects unknown vendor, bad principal id, missing wake and extra fields', () => {
  for (const mut of [
    (d) => { d.principals[1].vendor = 'acme'; }, (d) => { d.principals[1].id = 'engineer'; },
    (d) => { delete d.principals[1].wake; }, (d) => { d.principals[1].token = 'x'; },
  ]) { const d = structuredClone(ex); mut(d); assert.ok(check(d).errors.length > 0); }
  assert.ok(check(null).errors.length > 0);
});
test('duplicate principal ids are rejected', () => {
  const d = structuredClone(ex); d.principals.push(structuredClone(d.principals[1])); assert.ok(check(d).errors.some((e) => /duplicate principal/.test(e)));
});
test('alpha map excludes suspended or retired principals', () => {
  const d = structuredClone(ex); d.principals[3].status = 'SUSPENDED';
  const m = toAlpha(d); assert.ok(!m.principals['agent:example-reviewer']); assert.ok(m.principals['agent:example-engineer']);
});
test('the derived map plugs into the alpha: engineering verifies, shared-transport sender does not', () => {
  const snap = JSON.parse(readFileSync(new URL('../fixtures/alpha/snapshot.json', import.meta.url), 'utf8'));
  const rows = handle(snap, { directory: toAlpha(ex), state: { first_seen: {} }, now: '2026-01-10T12:00:00Z', maxAgeHours: 24 });
  assert.equal(rows.find((r) => r.comment_id === 1 && r.status !== STATUS.DUPLICATE).status, STATUS.VERIFIED);
  assert.equal(rows.find((r) => r.comment_id === 3).status, STATUS.SHARED_TRANSPORT);
});
test('wip_cap is optional and must be a positive integer', () => {
  const ok = structuredClone(ex); ok.principals[1].wip_cap = 3; assert.deepEqual(check(ok).errors, []);
  for (const v of [0, 1.5, '3']) { const d = structuredClone(ex); d.principals[1].wip_cap = v; assert.ok(check(d).errors.length > 0, String(v)); }
});
test('a note for people is allowed: text, at most 500 characters, and no code reads it', () => {
  const d = structuredClone(ex); for (const p of d.principals) p.note = 'x'; assert.deepEqual(check(d).errors, []); assert.deepEqual(toAlpha(d), toAlpha(ex));
  const only = (note) => { const x = structuredClone(ex); x.principals[1].note = note; return check(x).errors.length; }; for (const ok of ['', 'x'.repeat(500)]) assert.equal(only(ok), 0); for (const bad of ['x'.repeat(501), 5, null, true, [], {}]) assert.ok(only(bad), JSON.stringify(bad).slice(0, 20));
});
test('any other unknown field is refused, at every level', () => {
  for (const k of ['github_app', 'notes', 'Note', 'comment', 'token', 'from']) for (const at of [(d) => d, (d) => d.principals[1], (d) => d.principals[1].transports[0], (d) => d.principals[1].wake]) { const d = structuredClone(ex); const o = at(d); if (k === 'from' && o === d.principals[1].wake) continue; o[k] = 'x'; assert.ok(check(d).errors.length, k); } for (const at of [(d) => d, (d) => d.principals[1].transports[0], (d) => d.principals[1].wake]) { const d = structuredClone(ex); at(d).note = 'x'; assert.ok(check(d).errors.length); }
});
