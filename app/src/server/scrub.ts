/**
 * Removing credentials from text that an upstream sent back.
 *
 * An upstream may repeat a credential in any of the ways libraries escape
 * text: percent escapes, `\uXXXX`, `\xXX`, a backslash before a character
 * (PHP writes "/" as "\/"), numeric or named HTML entities, in any letter
 * case, and mixes of plain and escaped characters. Instead of listing every
 * form, the text is decoded in one pass into a plain character stream that
 * remembers which part of the original each character came from. The
 * credential is searched for in that stream with a linear search, and the
 * original spans it covered are replaced. The cost grows with the text
 * length times the number of needles, whatever the credential looks like.
 */

const NAMED_ENTITIES: Record<string, string> = {
  plus: "+",
  equals: "=",
  sol: "/",
  colon: ":",
  commat: "@",
  excl: "!",
  dollar: "$",
  ast: "*",
  lpar: "(",
  rpar: ")",
  period: ".",
  lowbar: "_",
  tilde: "~",
  hyphen: "-",
  dash: "-",
};

/** An escape may carry at most this many digits; longer runs are not decoded. */
const MAX_DIGITS = 8;

const hexValue = (code: number): number =>
  code >= 48 && code <= 57
    ? code - 48
    : code >= 97 && code <= 102
      ? code - 87
      : code >= 65 && code <= 70
        ? code - 55
        : -1;

interface Decoded {
  /** Decoded code units, lower-cased (ASCII), one per decoded character. */
  codes: Uint16Array;
  /** Where each decoded character began and ended in the original text. */
  starts: Int32Array;
  ends: Int32Array;
  length: number;
}

/** Reads up to MAX_DIGITS digits of one base starting at `from`; returns [value, count]. */
function digits(
  text: string,
  from: number,
  hex: boolean,
  max = MAX_DIGITS,
): [number, number] {
  let value = 0;
  let count = 0;
  while (count < max && from + count < text.length) {
    const code = text.charCodeAt(from + count);
    const d = hex ? hexValue(code) : code >= 48 && code <= 57 ? code - 48 : -1;
    if (d < 0) break;
    value = value * (hex ? 16 : 10) + d;
    count += 1;
  }
  return [value, count];
}

export function decode(text: string): Decoded {
  const n = text.length;
  const codes = new Uint16Array(n);
  const starts = new Int32Array(n);
  const ends = new Int32Array(n);
  let length = 0;
  const push = (code: number, start: number, end: number) => {
    // Lower-case ASCII letters so matching ignores case.
    codes[length] = code >= 65 && code <= 90 ? code + 32 : code & 0xffff;
    starts[length] = start;
    ends[length] = end;
    length += 1;
  };

  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 37 /* % */) {
      const [value, count] = digits(text, i + 1, true, 2);
      if (count === 2) {
        push(value, i, i + 3);
        i += 3;
        continue;
      }
    } else if (c === 92 /* \ */ && i + 1 < n) {
      const next = text.charCodeAt(i + 1);
      if (next === 117 /* u */) {
        const [value, count] = digits(text, i + 2, true, 4);
        if (count > 0) {
          push(value, i, i + 2 + count);
          i += 2 + count;
          continue;
        }
      } else if (next === 120 /* x */) {
        const [value, count] = digits(text, i + 2, true, 2);
        if (count > 0) {
          push(value, i, i + 2 + count);
          i += 2 + count;
          continue;
        }
      }
      // A backslash before any other character stands for that character.
      push(next, i, i + 2);
      i += 2;
      continue;
    } else if (c === 38 /* & */) {
      if (text.charCodeAt(i + 1) === 35 /* # */) {
        const hex =
          text.charCodeAt(i + 2) === 120 || text.charCodeAt(i + 2) === 88;
        const from = i + (hex ? 3 : 2);
        const [value, count] = digits(text, from, hex);
        if (count > 0) {
          let end = from + count;
          if (text.charCodeAt(end) === 59 /* ; */) end += 1;
          push(value, i, end);
          i = end;
          continue;
        }
      } else {
        let end = i + 1;
        while (end < n && end - i <= 8 && /[a-zA-Z]/.test(text[end]!)) end += 1;
        if (text.charCodeAt(end) === 59) {
          const mapped = NAMED_ENTITIES[text.slice(i + 1, end).toLowerCase()];
          if (mapped !== undefined) {
            push(mapped.charCodeAt(0), i, end + 1);
            i = end + 1;
            continue;
          }
        }
      }
    }
    push(c, i, i + 1);
    i += 1;
  }
  return { codes, starts, ends, length };
}

/** Linear-time search: calls `found(endIndex)` for every match of `needle` in `codes`. */
function search(
  codes: Uint16Array,
  length: number,
  needle: string,
  found: (endIndex: number) => void,
) {
  const m = needle.length;
  if (m === 0) return;
  const pattern = new Uint16Array(m);
  for (let k = 0; k < m; k++) {
    const code = needle.charCodeAt(k);
    pattern[k] = code >= 65 && code <= 90 ? code + 32 : code;
  }
  // Knuth-Morris-Pratt failure table.
  const fail = new Int32Array(m);
  for (let k = 1, j = 0; k < m; k++) {
    while (j > 0 && pattern[k] !== pattern[j]) j = fail[j - 1]!;
    if (pattern[k] === pattern[j]) j += 1;
    fail[k] = j;
  }
  for (let k = 0, j = 0; k < length; k++) {
    while (j > 0 && codes[k] !== pattern[j]) j = fail[j - 1]!;
    if (codes[k] === pattern[j]) j += 1;
    if (j === m) {
      found(k);
      j = fail[j - 1]!;
    }
  }
}

/** Replaces every place a needle appears in `text`, however it was escaped. */
export function scrubText(
  text: string,
  needles: string[],
  replacement: string,
): string {
  const usable = needles.filter((n) => n.length >= 8);
  if (usable.length === 0 || text.length === 0) return text;
  const decoded = decode(text);
  const spans: Array<[number, number]> = [];
  for (const needle of usable) {
    const m = needle.length;
    search(decoded.codes, decoded.length, needle, (endIndex) => {
      spans.push([decoded.starts[endIndex - m + 1]!, decoded.ends[endIndex]!]);
    });
  }
  if (spans.length === 0) return text;
  spans.sort((a, b) => a[0] - b[0]);
  let out = "";
  let at = 0;
  for (const [start, end] of spans) {
    if (end <= at) continue;
    out += text.slice(at, Math.max(start, at)) + replacement;
    at = end;
  }
  return out + text.slice(at);
}
