// Agent directory (BC-3): validate a directory, report attribution problems, and derive the
// trusted-context map used by the envelope validator and the alpha slice.
//
//   node tools/directory.mjs check DIRECTORY.json        (exit 1 on schema errors)
//   node tools/directory.mjs alpha DIRECTORY.json        (prints the alpha --directory JSON)
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/main.js';

const here = fileURLToPath(new URL('..', import.meta.url));
const load = (f) => JSON.parse(readFileSync(join(here, 'schemas', f), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
addFormats(ajv); ajv.addSchema(load('vocabulary.schema.json'));
const schemaCheck = ajv.compile(load('directory.schema.json'));

/** Returns { errors, warnings, shared } without throwing. Shared transports make attribution impossible. */
export function check(dir) {
  const errors = []; const warnings = [];
  if (!dir || typeof dir !== 'object') return { errors: ['/ directory must be an object'], warnings, shared: [] };
  if (!schemaCheck(dir)) for (const e of schemaCheck.errors) errors.push(`${e.instancePath || '/'} ${e.message}`);
  const ids = new Set(); const byTransport = new Map();
  for (const p of dir.principals || []) {
    if (ids.has(p.id)) errors.push(`duplicate principal ${p.id}`); ids.add(p.id);
    for (const t of p.transports || []) {
      const k = `${t.provider}:${t.user_id}`;
      if (!byTransport.has(k)) byTransport.set(k, { login: t.login, principals: [] });
      byTransport.get(k).principals.push(p.id);
    }
    // wake.threads: each sender must be one that may wake this principal, and a thread belongs to one sender (names compared without case).
    if (p.wake && p.wake.threads && typeof p.wake.threads === 'object' && !Array.isArray(p.wake.threads)) {
      const owner = new Map();
      for (const [sender, list] of Object.entries(p.wake.threads)) {
        if (!Array.isArray(p.wake.from) || !p.wake.from.includes(sender)) errors.push(`${p.id} wake.threads names ${sender}, which is not in its wake.from`);
        for (const th of Array.isArray(list) ? list : []) {
          const k = String(th).toLowerCase();
          if (owner.has(k) && owner.get(k) !== sender) errors.push(`${p.id} wake.threads gives ${th} to both ${owner.get(k)} and ${sender}`); else owner.set(k, sender);
        }
      }
    }
    if (p.status === 'ACTIVE' && !(p.transports || []).length && p.vendor !== 'human') warnings.push(`${p.id} is ACTIVE with no verified transport`);
  }
  const shared = [...byTransport.values()].filter((v) => v.principals.length > 1);
  for (const s of shared) warnings.push(`transport ${s.login} is shared by ${s.principals.join(', ')}: their messages cannot be attributed`);
  return { errors, warnings, shared };
}

/**
 * Trusted-context map for the alpha slice: active or degraded principals and their verified transports. `holders` lists every
 * account of every entry, whatever its status, so an account two entries hold is recognised as nobody's.
 */
export function toAlpha(dir) {
  const principals = {}; const wake_from = {}; const wake_threads = {}; const holders = [];
  for (const p of dir.principals || []) {
    for (const t of p.transports || []) holders.push({ principal: p.id, login: t.login, user_id: t.user_id });
    if (!['ACTIVE', 'DEGRADED'].includes(p.status)) continue;
    if (p.wake && Object.hasOwn(p.wake, 'from')) wake_from[p.id] = Array.isArray(p.wake.from) ? p.wake.from : []; // present but malformed: nobody
    if (p.wake && Object.hasOwn(p.wake, 'threads')) wake_threads[p.id] = p.wake.threads; // kept as written: the reader refuses everyone if it is malformed
    principals[p.id] = (p.transports || []).filter((t) => t.provider === 'github').map((t) => ({ login: t.login, user_id: t.user_id, verified_at: t.verified_at }));
  }
  return { principals, wake_from, wake_threads, holders };
}

if (isMain(import.meta.url)) {
  const [cmd, file] = process.argv.slice(2);
  const dir = JSON.parse(readFileSync(file, 'utf8'));
  if (cmd === 'check') { const r = check(dir); console.log(JSON.stringify(r, null, 2)); process.exit(r.errors.length ? 1 : 0); }
  else if (cmd === 'alpha') { const r = check(dir); if (r.errors.length) { console.error(r.errors.join('\n')); process.exit(1); } console.log(JSON.stringify(toAlpha(dir), null, 2)); }
  else { console.error('usage: directory.mjs check|alpha FILE'); process.exit(2); }
}
