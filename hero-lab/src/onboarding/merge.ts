/**
 * Puts two devices' work together. `base` is what both started from, `mine`
 * is this page's answers and `theirs` is what the server has now. Whatever
 * only one side changed is kept. Where both changed the same answer, mine
 * wins: it is the one being typed right now.
 */
export function merge<T>(base: unknown, mine: T, theirs: unknown): T {
  return mix(base, mine, theirs) as T;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const hasIds = (v: unknown[]) => v.every((x) => isObj(x) && typeof x.id === "string");
const byId = (v: unknown): Obj =>
  Object.fromEntries((Array.isArray(v) && hasIds(v) ? v : []).map((x) => [(x as { id: string }).id, x]));

function mix(base: unknown, mine: unknown, theirs: unknown): unknown {
  if (same(mine, base)) return theirs;
  if (same(theirs, base) || same(mine, theirs)) return mine;

  if (isObj(mine) && isObj(theirs)) {
    const b = isObj(base) ? base : {};
    const out: Obj = {};
    for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
      const v = mix(b[k], mine[k], theirs[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }

  if (Array.isArray(mine) && Array.isArray(theirs)) {
    // offers: matched up by id, so each can be edited on its own
    if (hasIds(mine) && hasIds(theirs)) {
      const [b, m, t] = [byId(base), byId(mine), byId(theirs)];
      return [...new Set([...Object.keys(m), ...Object.keys(t)])]
        .map((id) => mix(b[id], m[id], t[id]))
        .filter((x) => x !== undefined);
    }
    // ticked boxes: in if both have it, or if either side added it
    const b: unknown[] = Array.isArray(base) ? base : [];
    return [...new Set([...mine, ...theirs])].filter((x) =>
      mine.includes(x) && theirs.includes(x) ? true : !b.includes(x)
    );
  }
  return mine;
}
