/**
 * Request bodies are checked for their depth before anything walks them recursively (zod, structured clone for the
 * document workers, JSON.stringify): deeper input would overflow the stack there. Real content stays far below the
 * limit; nested lists in the editor add a few levels each.
 */
export const MAX_JSON_DEPTH = 256

/** Whether a parsed JSON value nests deeper than `max` arrays and objects. Iterative, so it cannot overflow itself. */
export function tooDeep(value: unknown, max = MAX_JSON_DEPTH): boolean {
  const stack: [unknown, number][] = [[value, 0]]
  while (stack.length) {
    const [item, depth] = stack.pop()!
    if (typeof item !== 'object' || item === null) continue
    if (depth >= max) return true
    for (const child of Array.isArray(item) ? item : Object.values(item)) stack.push([child, depth + 1])
  }
  return false
}
