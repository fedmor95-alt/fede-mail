/**
 * A short mark (FNV-1a) that changes when the text changes and cannot be
 * turned back into it. It lets code notice that a key or an address changed
 * without keeping a copy of them.
 */
export function textMark(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}
