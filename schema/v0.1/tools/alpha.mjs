// Private alpha slice: authoritative source read -> verified
// information-only envelope -> bounded handling -> static private projection.
//
// Offline and reproducible. Inputs are an authoritative snapshot of source records (GitHub
// issue comments as returned by the API, read fresh by the receiver), a verified directory
// and a first-seen store. Nothing here sends, merges or triggers anything.
//
//   node tools/alpha.mjs --input SNAPSHOT.json --directory DIR.json --state STATE.json \
//        --now ISO --out STATUS.md [--max-age-hours 24] [--max-source-age-minutes 30]
//
// SNAPSHOT.json: { "mode": "fixture" | "live", "observed_at": ISO, "records": [ <comment> ] }
//   <comment> needs id, user.login, user.id, created_at, updated_at, html_url, body.
// DIR.json:      { "principals": { "agent:x": [ { "login": "...", "user_id": 123 } ] } }
// STATE.json:    first-seen store, created if missing. Fixture runs must use a fixture state.
import { readFileSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { extract, validate } from './envelope.mjs';
import { pathToFileURL } from 'node:url';

export const STATUS = {
  VERIFIED: 'VERIFIED', UNAUTHENTICATED: 'UNAUTHENTICATED', SHARED_TRANSPORT: 'SHARED_TRANSPORT',
  DUPLICATE: 'DUPLICATE', STALE: 'STALE', SOURCE_STALE: 'SOURCE_STALE', UNKNOWN_PRINCIPAL: 'UNKNOWN_PRINCIPAL', NO_ENVELOPE: 'NO_ENVELOPE',
  INVALID: 'INVALID', MISSING_METADATA: 'MISSING_METADATA',
};

/** First-seen scope (scoped by producer): authenticated producer plus its logical message ID, so producers never share a namespace. */
export function firstSeenKey(producer, messageId) { return `${producer}|${messageId}`; }

/** Transport identities (login and stable user id) mapped to more than one principal. */
function sharedTransports(directory) {
  const seen = new Map();
  for (const [principal, ids] of Object.entries(directory.principals || {})) {
    for (const id of ids) for (const key of [`login:${id.login}`, `id:${id.user_id}`]) {
      if (!seen.has(key)) seen.set(key, new Set());
      seen.get(key).add(principal);
    }
  }
  return new Set([...seen].filter(([, ps]) => ps.size > 1).map(([k]) => k));
}

/** Classify one authoritative source record. Pure function of its inputs. */
export function classify(rec, { directory, state, now, maxAgeHours }) {
  const meta = rec && rec.user && typeof rec.user.login === 'string' && Number.isInteger(rec.user.id)
    && Number.isInteger(rec.id) && typeof rec.created_at === 'string' && !Number.isNaN(Date.parse(rec.created_at))
    && typeof rec.html_url === 'string';
  const row = { comment_id: rec && rec.id, source: rec && rec.html_url, source_created_at: rec && rec.created_at };
  if (!meta) return { ...row, status: STATUS.MISSING_METADATA, reason: 'required source metadata missing or malformed' };

  const ex = extract(rec.body);
  if (!ex.envelope) return { ...row, status: ex.error === 'no connect-envelope block' ? STATUS.NO_ENVELOPE : STATUS.INVALID, reason: ex.error };
  const env = ex.envelope;
  Object.assign(row, { message_id: env.message_id, from: env.from, type: env.type });

  const v = validate(env);
  if (!v.valid) return { ...row, status: STATUS.INVALID, reason: v.errors.slice(0, 3).join('; ') };

  const shared = sharedTransports(directory);
  if (shared.has(`login:${rec.user.login}`) || shared.has(`id:${rec.user.id}`)) {
    return { ...row, status: STATUS.SHARED_TRANSPORT, reason: `transport ${rec.user.login} is mapped to more than one principal; sender cannot be attributed` };
  }
  const allowed = (directory.principals || {})[env.from];
  if (!Array.isArray(allowed)) return { ...row, status: STATUS.UNKNOWN_PRINCIPAL, reason: `${env.from} is not in the verified directory` };
  if (!allowed.some((a) => a.login === rec.user.login && a.user_id === rec.user.id)) {
    return { ...row, status: STATUS.UNAUTHENTICATED, reason: `observed ${rec.user.login} (${rec.user.id}) is not mapped to ${env.from}` };
  }
  // Envelope time is a claim; the source creation time is authoritative and never refreshed by edits.
  if (Date.parse(env.created_at) > Date.parse(rec.created_at) + 120000) {
    return { ...row, status: STATUS.INVALID, reason: 'envelope created_at is later than the source record creation time' };
  }
  const key = firstSeenKey(env.from, env.message_id);
  const prior = state.first_seen[key];
  if (prior) return { ...row, status: STATUS.DUPLICATE, reason: `first seen as comment ${prior.comment_id} at ${prior.first_seen_at}` };
  const ageMs = Date.parse(now) - Date.parse(rec.created_at);
  if (env.expires_at && Date.parse(env.expires_at) <= Date.parse(now)) return { ...row, status: STATUS.STALE, reason: 'expired' };
  if (ageMs > maxAgeHours * 3600000) return { ...row, status: STATUS.STALE, reason: `source created ${Math.round(ageMs / 60000)} min before check (window ${maxAgeHours} h)` };
  if (ageMs < -120000) return { ...row, status: STATUS.INVALID, reason: 'source creation time is in the future' };
  return { ...row, key, status: STATUS.VERIFIED, reason: 'authenticated, fresh, first seen', to: env.to,
    needs_reply: !!(env.expected_response && env.expected_response.kind !== 'none') };
}

/** Source freshness and readability: the single boundary, checked before any acceptance. */
export function sourceUsable(snapshot, now, maxSourceAgeMinutes) {
  const age = (Date.parse(now) - Date.parse(snapshot && snapshot.observed_at)) / 60000;
  return { ok: Number.isFinite(age) && age >= 0 && age <= maxSourceAgeMinutes && !snapshot.read_error, ageMinutes: age };
}

/** Bounded information-only handling. A stale or unreadable source accepts nothing and never mutates first-seen state. */
export function handle(snapshot, { directory, state, now, maxAgeHours, maxSourceAgeMinutes = 30 }) {
  const src = sourceUsable(snapshot, now, maxSourceAgeMinutes);
  const ordered = [...(snapshot.records || [])].sort((a, b) => String(a && a.created_at).localeCompare(String(b && b.created_at)) || ((a && a.id) - (b && b.id)));
  const rows = [];
  for (const rec of ordered) {
    let row = classify(rec, { directory, state, now, maxAgeHours });
    if (row.status === STATUS.VERIFIED && !src.ok) row = { ...row, status: STATUS.SOURCE_STALE, reason: `source stale or unreadable (age ${Number.isFinite(src.ageMinutes) ? Math.round(src.ageMinutes) : 'unknown'} min); not accepted, first-seen unchanged` };
    if (row.status === STATUS.VERIFIED) state.first_seen[row.key] = { comment_id: row.comment_id, first_seen_at: now };
    rows.push(row);
  }
  return rows;
}

/** Static private projection: status and source link only, never message bodies. */
export function project(rows, { snapshot, now, maxSourceAgeMinutes }) {
  const { ok: sourceOk, ageMinutes: sourceAge } = sourceUsable(snapshot, now, maxSourceAgeMinutes);
  const replay = snapshot.mode !== 'live';
  const verified = rows.filter((r) => r.status === STATUS.VERIFIED);
  const exceptions = rows.filter((r) => r.status !== STATUS.VERIFIED);
  const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const lines = [
    '# Programme status (private)',
    '',
    `Checked at ${now}. Source observed at ${snapshot.observed_at || 'unknown'}. Mode: **${replay ? 'FIXTURE / REPLAY (not a live observation)' : 'LIVE'}**.`,
    '',
  ];
  if (snapshot && snapshot.read_error) lines.push(`> **SOURCE UNAVAILABLE**: ${String(snapshot.read_error).replace(/\n/g, ' ')}. Nothing was accepted.`, '');
  else if (!sourceOk) lines.push(`> **SOURCE STALE OR UNREADABLE**: no row is shown as verified (source age ${Number.isFinite(sourceAge) ? Math.round(sourceAge) : 'unknown'} min, limit ${maxSourceAgeMinutes} min).`, '');
  lines.push(`Verified: ${verified.length}. Exceptions: ${exceptions.length}.`, '', '## Verified', '');
  if (verified.length) {
    lines.push('| Message | From | Type | Needs reply | Source |', '|---|---|---|---|---|');
    for (const r of verified) lines.push(`| ${cell(r.message_id)}${replay ? ' (replay)' : ''} | ${cell(r.from)} | ${cell(r.type)} | ${r.needs_reply ? 'yes' : 'no'} | [source](${r.source}) |`);
  } else lines.push('None.');
  lines.push('', '## Exceptions', '');
  if (exceptions.length) {
    lines.push('| Status | Message | Reason | Source |', '|---|---|---|---|');
    for (const r of exceptions) lines.push(`| ${r.status} | ${cell(r.message_id || '-')} | ${cell(r.reason)} | ${r.source ? `[source](${r.source})` : '-'} |`);
  } else lines.push('None.');
  lines.push('');
  return lines.join('\n');
}

function arg(name, dflt) { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; }

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const now = arg('now', new Date().toISOString().replace(/\.\d+Z$/, 'Z'));
  const statePath = arg('state');
  let snapshot;
  try { snapshot = JSON.parse(readFileSync(arg('input'), 'utf8')); } catch (e) { snapshot = { observed_at: null, records: [], read_error: String(e.message) }; }
  const directory = JSON.parse(readFileSync(arg('directory'), 'utf8'));
  const state = statePath && existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { first_seen: {} };
  const maxSourceAgeMinutes = Number(arg('max-source-age-minutes', 30));
  const rows = handle(snapshot, { directory, state, now, maxAgeHours: Number(arg('max-age-hours', 24)), maxSourceAgeMinutes });
  const md = project(rows, { snapshot, now, maxSourceAgeMinutes });
  writeFileSync(arg('out'), md);
  if (statePath) writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');
  const counts = rows.reduce((a, r) => ({ ...a, [r.status]: (a[r.status] || 0) + 1 }), {});
  console.log(JSON.stringify({ mode: snapshot.mode || 'unknown', read_error: snapshot.read_error || null, counts }));
  process.exit(snapshot.read_error ? 2 : 0);
}
