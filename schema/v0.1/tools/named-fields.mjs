// Fields a record's owner writes for the founder. An allowed value is passed on exactly as written; anything else is dropped
// and named, never altered. Nothing is worked out, and there is no default: `none` is a value somebody wrote.
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Variation_Selector}\u2800]/u;
const line = (v, max) => typeof v === 'string' && v === v.trim() && [...v].length <= max && !UNSEEN.test(v) && /[\p{L}\p{N}]/u.test(v);
/** One sentence on one line, up to 120 characters, not a list. */
const sentence = (v) => line(v, 120) && !/[.!?]\s+\S/.test(v) && !/^(?:[-*]|\d+[.)])\s/.test(v);
const FULL = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const realDay = (v) => new Date(Date.UTC(+v.slice(0, 4), +v.slice(5, 7) - 1, +v.slice(8, 10))).getUTCDate() === +v.slice(8, 10);
const FIELDS = {
  next_step: sentence,
  next_by: (v) => v === 'none' || (typeof v === 'string' && FULL.test(v) && realDay(v)),
  founder_action: (v) => v === 'none' || (typeof v === 'string' && /^(?=.{3,60}$)[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+(?:@\d{4}-\d{2}-\d{2})?$/.test(v)),
  plain_title: (v) => line(v, 160),
  turn: (v) => v === 'founder' || (typeof v === 'string' && /^(?:agent|human):[a-z0-9-]{1,63}$/.test(v)),
  you_do: sentence,
  minutes: (v) => Number.isInteger(v) && v >= 1 && v <= 480,
  about: sentence,
};
export const OCCURRENCE_FIELDS = Object.keys(FIELDS);
export const ROADMAP_FIELDS = ['next_step', 'next_by', 'founder_action', 'plain_title'];
const has = (r, k) => r !== null && typeof r === 'object' && Object.hasOwn(r, k);
/** The record's own allowed values, of these fields only. */
export const namedFields = (r, names) => Object.fromEntries(names.filter((k) => has(r, k) && FIELDS[k](r[k])).map((k) => [k, r[k]]));
/** The names of the fields that are there and not allowed. */
export const droppedFields = (r, names) => names.filter((k) => has(r, k) && !FIELDS[k](r[k]));
export const NOT_ALLOWED = 'is not an allowed value, so it is dropped';
