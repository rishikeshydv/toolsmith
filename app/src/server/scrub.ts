/**
 * Removing credentials from text that an upstream sent back.
 *
 * An upstream may repeat a credential in any of the ways libraries escape
 * text: percent escapes, `\uXXXX`, `\xXX`, a backslash before a character
 * (PHP writes "/" as "\/"), numeric or named HTML entities, in any letter
 * case, in mixes of plain and escaped characters, and escaped more than once
 * (a login redirect that carries the original URL; JSON inside a JSON
 * string). Instead of listing every form, the text is decoded, up to three
 * rounds, into plain character streams that remember which part of the
 * original each character came from. The credential is searched for in each
 * stream with a linear search, and the original spans it covered are
 * replaced. The cost grows with the text length times the number of needles
 * (times at most four streams), whatever the credential looks like.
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
  amp: "&",
  num: "#",
  percnt: "%",
  bsol: "\\",
};

/** An escape may carry at most this many digits; longer runs are not decoded. */
const MAX_DIGITS = 8;
const MAX_ROUNDS = 3;

/** A run of characters, each remembering where it came from in the original text. */
interface Stream {
  codes: Uint16Array;
  starts: Int32Array;
  ends: Int32Array;
  length: number;
}

const hexValue = (code: number): number =>
  code >= 48 && code <= 57
    ? code - 48
    : code >= 97 && code <= 102
      ? code - 87
      : code >= 65 && code <= 70
        ? code - 55
        : -1;

function streamOf(text: string): Stream {
  const n = text.length;
  const codes = new Uint16Array(n);
  const starts = new Int32Array(n);
  const ends = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    codes[i] = text.charCodeAt(i);
    starts[i] = i;
    ends[i] = i + 1;
  }
  return { codes, starts, ends, length: n };
}

/** Reads up to `max` digits of one base starting at `from`; returns [value, count]. */
function digits(
  codes: Uint16Array,
  length: number,
  from: number,
  hex: boolean,
  max = MAX_DIGITS,
): [number, number] {
  let value = 0;
  let count = 0;
  while (count < max && from + count < length) {
    const code = codes[from + count]!;
    const d = hex ? hexValue(code) : code >= 48 && code <= 57 ? code - 48 : -1;
    if (d < 0) break;
    value = value * (hex ? 16 : 10) + d;
    count += 1;
  }
  return [value, count];
}

const isLetter = (code: number) =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

/** Undoes one layer of escaping. */
function decodeOnce(input: Stream): Stream {
  const { codes: src, starts: s0, ends: e0, length: n } = input;
  const codes = new Uint16Array(n);
  const starts = new Int32Array(n);
  const ends = new Int32Array(n);
  let length = 0;
  const push = (code: number, from: number, to: number) => {
    codes[length] = code & 0xffff;
    starts[length] = s0[from]!;
    ends[length] = e0[to - 1]!;
    length += 1;
  };

  let i = 0;
  while (i < n) {
    const c = src[i]!;
    if (c === 37 /* % */) {
      const [value, count] = digits(src, n, i + 1, true, 2);
      if (count === 2) {
        push(value, i, i + 3);
        i += 3;
        continue;
      }
    } else if (c === 92 /* \ */ && i + 1 < n) {
      const next = src[i + 1]!;
      if (next === 117 /* u */) {
        const [value, count] = digits(src, n, i + 2, true, 4);
        if (count > 0) {
          push(value, i, i + 2 + count);
          i += 2 + count;
          continue;
        }
      } else if (next === 120 /* x */) {
        const [value, count] = digits(src, n, i + 2, true, 2);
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
      if (src[i + 1] === 35 /* # */) {
        const hex = src[i + 2] === 120 || src[i + 2] === 88;
        const from = i + (hex ? 3 : 2);
        const [value, count] = digits(src, n, from, hex);
        if (count > 0) {
          let end = from + count;
          if (src[end] === 59 /* ; */) end += 1;
          push(value, i, end);
          i = end;
          continue;
        }
      } else {
        let end = i + 1;
        while (end < n && end - i <= 8 && isLetter(src[end]!)) end += 1;
        if (src[end] === 59) {
          const name = String.fromCharCode(...src.subarray(i + 1, end));
          const mapped = NAMED_ENTITIES[name.toLowerCase()];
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

/** Linear-time search: calls `found(startIndex, endIndex)` for every match of `needle`, ignoring ASCII case. */
function search(
  stream: Stream,
  needle: string,
  found: (startIndex: number, endIndex: number) => void,
) {
  const m = needle.length;
  if (m === 0) return;
  const lower = (code: number) => (code >= 65 && code <= 90 ? code + 32 : code);
  const pattern = new Uint16Array(m);
  for (let k = 0; k < m; k++) pattern[k] = lower(needle.charCodeAt(k));
  // Knuth-Morris-Pratt failure table.
  const fail = new Int32Array(m);
  for (let k = 1, j = 0; k < m; k++) {
    while (j > 0 && pattern[k] !== pattern[j]) j = fail[j - 1]!;
    if (pattern[k] === pattern[j]) j += 1;
    fail[k] = j;
  }
  const { codes, length } = stream;
  for (let k = 0, j = 0; k < length; k++) {
    const code = lower(codes[k]!);
    while (j > 0 && code !== pattern[j]) j = fail[j - 1]!;
    if (code === pattern[j]) j += 1;
    if (j === m) {
      found(k - m + 1, k);
      j = fail[j - 1]!;
    }
  }
}

/**
 * The merged spans of `text` (as [start, end) offsets) where a needle
 * appears, however escaped. Matches are counted in a difference array as they
 * are found, so a body made of millions of overlapping matches costs time but
 * no memory, and later decoding rounds add nothing that was already counted.
 */
export function findSpans(
  text: string,
  needles: string[],
): Array<[number, number]> {
  const usable = needles.filter((n) => n.length >= 8);
  if (usable.length === 0 || text.length === 0) return [];
  const diff = new Int32Array(text.length + 1);
  let any = false;
  let stream = streamOf(text);
  for (let round = 0; round <= MAX_ROUNDS; round++) {
    for (const needle of usable) {
      search(stream, needle, (from, to) => {
        diff[stream.starts[from]!]! += 1;
        diff[stream.ends[to]!]! -= 1;
        any = true;
      });
    }
    if (round === MAX_ROUNDS) break;
    const next = decodeOnce(stream);
    if (next.length === stream.length) break; // nothing was escaped
    stream = next;
  }
  if (!any) return [];
  const merged: Array<[number, number]> = [];
  let depth = 0;
  let open = -1;
  for (let i = 0; i <= text.length; i++) {
    depth += diff[i]!;
    if (depth > 0 && open < 0) open = i;
    else if (depth <= 0 && open >= 0) {
      merged.push([open, i]);
      open = -1;
    }
  }
  return merged;
}

function redact(
  text: string,
  spans: Array<[number, number]>,
  replacement: string,
): string {
  let out = "";
  let at = 0;
  for (const [start, end] of spans) {
    out += text.slice(at, start) + replacement;
    at = end;
  }
  return out + text.slice(at);
}

/** Replaces every place a needle appears in `text`, however it was escaped. */
export function scrubText(
  text: string,
  needles: string[],
  replacement: string,
): string {
  const spans = findSpans(text, needles);
  return spans.length === 0 ? text : redact(text, spans, replacement);
}

/**
 * Scrubs `text` and keeps at most `maxBytes` of it. The cut is made on the
 * original text, before anything is replaced, and moved back to the start of
 * any credential it would split, so no part of a credential survives at the
 * end however it was escaped or however much the replacements shrink the
 * text. `forceCut` marks text that is already known to be incomplete (the
 * read stopped early): its last stretch is always cut.
 */
export function scrubAndCut(
  text: string,
  needles: string[],
  replacement: string,
  maxBytes: number,
  forceCut: boolean,
  tailMargin = 0,
): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (!forceCut && bytes.length <= maxBytes) {
    return { text: scrubText(text, needles, replacement), truncated: false };
  }
  // The longest start that fits in maxBytes, without splitting a character.
  // Text that was read only in part always loses its last `tailMargin` bytes,
  // whatever the charset it was decoded from.
  const limit = forceCut
    ? Math.max(0, Math.min(maxBytes, bytes.length - tailMargin))
    : maxBytes;
  let cut = bytes.subarray(0, limit).toString("utf8").replace(/�+$/, "").length;
  const spans = findSpans(text, needles);
  for (const [start, end] of spans) {
    if (start < cut && cut < end) {
      cut = start;
      break;
    }
  }
  const kept = spans.filter(([, end]) => end <= cut);
  let out = redact(text.slice(0, cut), kept, replacement);
  // Replacements can be longer than what they replace; stay within the limit.
  const outBytes = Buffer.from(out, "utf8");
  if (outBytes.length > maxBytes) {
    out = outBytes.subarray(0, maxBytes).toString("utf8").replace(/�+$/, "");
  }
  return { text: out, truncated: true };
}
