// The next free message id for abos-post --id next, taken from its own ledger: the outbox and the kept reservations.
// usage: node next-id.mjs fingerprint|peek|reserve REPO NUMBER ENVELOPE.json TEXT_FILE
//   peek and reserve read STATE (state folder) and PREFIX from the environment and print PREFIX-N, N above every number sent or
//   reserved. reserve also creates STATE/outbox.pending/PREFIX-N, under one lock, so callers at the same time get different ids.
//   Both refuse a message whose fingerprint an existing reservation holds: a retry must not post it again under a new number.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withLock } from '../lib/lock.js';

/** What makes two messages the same: where, who, what kind, the text and any result. Not the id, the times or the label. */
export const fingerprint = (repo, number, e, text) => createHash('sha256').update(JSON.stringify([repo, number, e.from, e.to, e.cc ?? [], e.type, e.in_reply_to ?? [], e.subject_ref ?? '', text, ...(e.result ? [e.result] : [])])).digest('hex');

function scan(state, prefix, mark) {
  const outbox = join(state, 'outbox.jsonl'); const pending = join(state, 'outbox.pending');
  const sent = existsSync(outbox) ? readFileSync(outbox, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l).message_id) : [];
  const held = existsSync(pending) ? readdirSync(pending) : [];
  for (const id of held) if (readFileSync(join(pending, id), 'utf8').split('\n')[1] === mark) throw new Error(`the same message was already sent or attempted as ${id} (pending file ${join(pending, id)}); check the thread for message_id ${id}. To send it again on purpose, give a new explicit --id`);
  const numbers = [...sent, ...held].filter((id) => typeof id === 'string' && id.startsWith(`${prefix}-`)).map((id) => id.slice(prefix.length + 1)).filter((s) => /^[0-9]{1,9}$/.test(s)).map(Number);
  return numbers.reduce((a, b) => Math.max(a, b), 0) + 1;
}

export const peek = (state, prefix, mark) => `${prefix}-${scan(state, prefix, mark)}`;

function reserveOnce(state, prefix, mark) {
  const pending = join(state, 'outbox.pending'); mkdirSync(pending, { recursive: true, mode: 0o700 });
  return withLock(pending, () => {
    for (let n = scan(state, prefix, mark); ; n += 1) {
      const id = `${prefix}-${n}`;
      // An explicit --id takes no lock, so it can take this number meanwhile: wx creates the file only if it is not there.
      try { writeFileSync(join(pending, id), `${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')}\n${mark}\n`, { flag: 'wx', mode: 0o600 }); return id; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
  }, 'BUSY');
}

/** Waits for a busy lock up to waitMs. A stale one is refused once seen twice: an owner that finishes between our two looks is not stale. */
export async function reserve(state, prefix, mark, waitMs = 15000) {
  const lock = join(state, 'outbox.pending.lock'); const end = Date.now() + waitMs; let stale = false;
  for (;;) {
    try { return reserveOnce(state, prefix, mark); } catch (e) {
      if (e.code === 'ESTALELOCK') { if (stale) throw e; stale = true; } else {
        if (e.message !== 'BUSY') throw e; stale = false;
        if (Date.now() >= end) { let pid = 'not recorded'; try { pid = readFileSync(join(lock, 'pid'), 'utf8'); } catch { /* none yet */ } throw new Error(`lock ${lock} (pid ${pid}) is still held after ${Math.round(waitMs / 1000)}s; retry, or remove it only if that pid is not running`); }
      }
      await new Promise((ok) => { setTimeout(ok, 20 + Math.random() * 60); });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [verb, repo, number, envelope, text] = process.argv.slice(2); const { STATE, PREFIX = '', ABOS_ID_WAIT_MS } = process.env;
  try {
    if (!['fingerprint', 'peek', 'reserve'].includes(verb) || !text) throw new Error('usage: node next-id.mjs fingerprint|peek|reserve REPO NUMBER ENVELOPE.json TEXT_FILE');
    const mark = fingerprint(repo, number, JSON.parse(readFileSync(envelope, 'utf8')), readFileSync(text, 'utf8'));
    if (verb !== 'fingerprint' && (!STATE || !/^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/.test(PREFIX))) throw new Error('STATE and a PREFIX of letters, digits and single hyphens are required');
    console.log(verb === 'fingerprint' ? mark : verb === 'peek' ? peek(STATE, PREFIX, mark) : await reserve(STATE, PREFIX, mark, /^[0-9]+$/.test(ABOS_ID_WAIT_MS || '') ? Number(ABOS_ID_WAIT_MS) : undefined));
  } catch (e) { console.error(`next-id: ${e.message}`); process.exitCode = 2; }
}
