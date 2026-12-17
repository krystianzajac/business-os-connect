// The next free message id for abos-post --id next, taken from its own ledger: the outbox and the kept reservations.
// usage: node next-id.mjs fingerprint|peek|reserve REPO NUMBER ENVELOPE.json TEXT_FILE
//   peek and reserve read STATE (state folder) and PREFIX from the environment and print PREFIX-N, N above every number sent or
//   reserved. reserve also creates STATE/outbox.pending/PREFIX-N, under one lock, so callers at the same time get different ids.
//   Both refuse a message whose fingerprint an existing reservation holds: a retry must not post it again under a new number.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from '../lib/lock.js';
import { isMain } from '../lib/main.js';

// The last part of an id holds at most 24 characters (schemas/vocabulary.schema.json, messageId).
const LAST_PART = 24;

/**
 * What makes two messages the same: where, who, what kind, the text, any result and the format asked for. Not the id, the times or the label.
 * One thread or one list of people written in two ways is still the same: case of REPO, order. abos-post drops zeros before NUMBER.
 */
export const fingerprint = (repo, number, e, text) => createHash('sha256').update(JSON.stringify([repo.toLowerCase(), number, e.from, sorted(e.to), sorted(e.cc), e.type, sorted(e.in_reply_to), e.subject_ref ?? '', text, ...(e.result || e.expected_response?.result_format ? [ordered(e.result ?? null), e.expected_response?.result_format ?? null] : [])])).digest('hex');

/** The same data with its fields in one order, so that their order in the file does not matter. */
const ordered = (x) => (Array.isArray(x) ? x.map(ordered) : x && typeof x === 'object' ? Object.keys(x).sort().map((k) => [k, ordered(x[k])]) : x);
const sorted = (list) => [...(list ?? [])].sort();

/** One above the highest number sent or reserved under this prefix. Numbers are exact at any length. */
function scan(state, prefix, mark, legacy) {
  const outbox = join(state, 'outbox.jsonl'); const pending = join(state, 'outbox.pending');
  const sent = existsSync(outbox) ? readFileSync(outbox, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l).message_id) : [];
  const held = existsSync(pending) ? readdirSync(pending) : [];
  for (const id of held) if (((m) => m === mark || (legacy !== undefined && m === legacy))(readFileSync(join(pending, id), 'utf8').split('\n')[1])) throw new Error(`the same message was already sent or attempted as ${id} (pending file ${join(pending, id)}); check the thread for message_id ${id}. To send it again on purpose, give a new explicit --id`);
  const numbers = [...sent, ...held].filter((id) => typeof id === 'string' && id.startsWith(`${prefix}-`)).map((id) => id.slice(prefix.length + 1)).filter((s) => /^[0-9]+$/.test(s)).map(BigInt);
  return numbers.reduce((a, b) => (a > b ? a : b), 0n) + 1n;
}

const idOf = (prefix, n) => {
  const id = `${prefix}-${n}`;
  if (id.split('-').slice(2).join('-').length > LAST_PART) throw new Error(`no free number left under the prefix ${prefix}: ${n} would make the id too long. Use another prefix`);
  return id;
};
export const peek = (state, prefix, mark, legacy) => idOf(prefix, scan(state, prefix, mark, legacy));

function reserveOnce(state, prefix, mark, legacy) {
  const pending = join(state, 'outbox.pending'); mkdirSync(pending, { recursive: true, mode: 0o700 });
  return withLock(pending, () => {
    for (let n = scan(state, prefix, mark, legacy); ; n += 1n) {
      const id = idOf(prefix, n);
      // An explicit --id takes no lock, so it can take this number meanwhile: wx creates the file only if it is not there.
      try { writeFileSync(join(pending, id), `${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')}\n${mark}\n`, { flag: 'wx', mode: 0o600 }); return id; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
  }, 'BUSY');
}

/** Waits for a busy lock up to waitMs. A stale one is refused once seen twice: an owner that finishes between our two looks is not stale. */
export async function reserve(state, prefix, mark, waitMs = 15000, legacy) {
  const lock = join(state, 'outbox.pending.lock'); const end = Date.now() + waitMs; let stale = false;
  for (;;) {
    try { return reserveOnce(state, prefix, mark, legacy); } catch (e) {
      if (e.code === 'ESTALELOCK') { if (stale) throw e; stale = true; } else {
        if (e.message !== 'BUSY') throw e; stale = false;
        if (Date.now() >= end) { let pid = 'not recorded'; try { pid = readFileSync(join(lock, 'pid'), 'utf8'); } catch { /* none yet */ } throw new Error(`lock ${lock} (pid ${pid}) is still held after ${Math.round(waitMs / 1000)}s; retry, or remove it only if that pid is not running`); }
      }
      await new Promise((ok) => { setTimeout(ok, 20 + Math.random() * 60); });
    }
  }
}

if (isMain(import.meta.url)) {
  const [verb, repo, number, envelope, text] = process.argv.slice(2); const { STATE, PREFIX = '', ABOS_ID_WAIT_MS } = process.env;
  try {
    if (!['fingerprint', 'peek', 'reserve'].includes(verb) || !text) throw new Error('usage: node next-id.mjs fingerprint|peek|reserve REPO NUMBER ENVELOPE.json TEXT_FILE');
    // REPO may be OWNER/REPO: the destination owner is part of what makes two messages the same. A reservation made before that
    // (its mark has the repository alone) still holds the message back, whichever owner it was for: a retry must not post twice.
    const e = JSON.parse(readFileSync(envelope, 'utf8')); const body = readFileSync(text, 'utf8');
    const mark = fingerprint(repo, number, e, body); const legacy = repo.includes('/') ? fingerprint(repo.slice(repo.indexOf('/') + 1), number, e, body) : undefined;
    if (verb !== 'fingerprint' && (!STATE || !/^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/.test(PREFIX))) throw new Error('STATE and a PREFIX of letters, digits and single hyphens are required');
    console.log(verb === 'fingerprint' ? mark : verb === 'peek' ? peek(STATE, PREFIX, mark, legacy) : await reserve(STATE, PREFIX, mark, /^[0-9]+$/.test(ABOS_ID_WAIT_MS || '') ? Number(ABOS_ID_WAIT_MS) : undefined, legacy));
  } catch (e) { console.error(`next-id: ${e.message}`); process.exitCode = 2; }
}
