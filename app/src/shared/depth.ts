/**
 * Tells whether a JSON-like value nests deeper than `limit` levels. It uses
 * an explicit stack, so a value nested thousands of levels deep cannot
 * overflow the call stack the way a recursive walk (or `JSON.stringify`)
 * would.
 */
export function exceedsDepth(value: unknown, limit: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 1]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!;
    if (typeof node !== "object" || node === null) continue;
    if (depth > limit) return true;
    for (const child of Object.values(node)) stack.push([child, depth + 1]);
  }
  return false;
}

/**
 * Tells whether any array inside a JSON-like value has more than `limit`
 * items. Walks with an explicit stack.
 */
export function hasLongArray(value: unknown, limit: number): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (typeof node !== "object" || node === null) continue;
    if (Array.isArray(node) && node.length > limit) return true;
    for (const child of Object.values(node)) stack.push(child);
  }
  return false;
}
