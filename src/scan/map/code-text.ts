/**
 * Reading code as text: blanking comments and strings, finding a line, matching brackets, and where a value written
 * after a `=` or `:` ends. The map's checks read every value with these, so they all agree on where it starts and
 * stops.
 *
 * For example, in `val Blue = Color(0xFF3366CC) // brand`, the value after the `=` is `Color(0xFF3366CC)`: the
 * comment is blanked first, so it's never part of a value, and a line like `// md = 16` holds no value at all.
 */

import type { Language } from "../../edit/notation.js";
import type { ValueKind } from "../types.js";

/** A value found, and where its text is written in the file: what an edit would replace. */
export interface Found<T> {
  value: T;
  start: number;
  end: number;
  kind: ValueKind;
}

/** Where some text is written in a file. */
export interface Span {
  start: number;
  end: number;
}

/** How many lines a value is read over. */
const MAX_VALUE_LINES = 40;

/** Skips the string starting at `at`, giving where it ends: a quote's own line, or a JavaScript template's close. */
export function stringEnd(text: string, at: number): number {
  const quote = text[at];
  for (let i = at + 1; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === quote) return i + 1;
    else if (c === "\n" && quote !== "`") return i;
  }
  return text.length;
}

/** `text` with its comments as spaces, at the same offsets: `//`, `/* *\/` (nested in Swift and Kotlin), and XML's
 * `<!-- -->`. A comment's quotes and brackets don't count, and strings are kept. */
export function withoutComments(text: string, language: Language): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " ";
  };
  for (let i = 0; i < text.length; i++) {
    if (language === "xml") {
      if (text.startsWith("<!--", i)) {
        const end = text.indexOf("-->", i + 4);
        const to = end === -1 ? text.length : end + 3;
        blank(i, to);
        i = to - 1;
      } else if (text.startsWith("<![CDATA[", i)) {
        // A CDATA section is text, not tags: blanked but its `<`, so the element holding it isn't read as plain text.
        const end = text.indexOf("]]>", i + 9);
        const to = end === -1 ? text.length : end + 3;
        blank(i + 1, to);
        i = to - 1;
      }
      continue;
    }
    const c = text[i];
    if (c === '"' || c === "'" || (c === "`" && language === "js")) {
      // Swift and Kotlin's `'` isn't a string: a character in Kotlin, never in Swift.
      if (c === "'" && language === "swift") continue;
      i = stringEnd(text, i) - 1;
    } else if (c === "/" && text[i + 1] === "/" && language !== "json") {
      const end = text.indexOf("\n", i);
      const to = end === -1 ? text.length : end;
      blank(i, to);
      i = to - 1;
    } else if (c === "/" && text[i + 1] === "*" && language !== "json") {
      const nests = language === "swift" || language === "kotlin";
      let depth = 0;
      let j = i;
      for (; j < text.length; j++) {
        if (text.startsWith("/*", j) && (nests || depth === 0)) {
          depth++;
          j++;
        } else if (text.startsWith("*/", j)) {
          depth--;
          j++;
          if (depth === 0) break;
        }
      }
      const to = Math.min(j + 1, text.length);
      blank(i, to);
      i = to - 1;
    }
  }
  return out.join("");
}

/** Where line `line` (1-based) of `text` starts and ends, or undefined for a line it doesn't have. */
export function lineAt(text: string, line: number): Span | undefined {
  if (!Number.isInteger(line) || line < 1) return undefined;
  const starts = lineStartsOf(text);
  const start = starts[line - 1];
  if (start === undefined) return undefined;
  const next = starts[line];
  return { start, end: next === undefined ? text.length : next - 1 };
}

/** Each line's start in `text`, found once per file until `forgetScopes`. */
export function lineStartsOf(text: string): number[] {
  const known = lineStarts.get(text);
  if (known) return known;
  const at = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) at.push(i + 1);
  lineStarts.set(text, at);
  return at;
}
const lineStarts = new Map<string, number[]>();

/** `text` with each string's contents as spaces, its quotes kept: where a definition can be, never inside one. */
export function withoutStrings(text: string): string {
  let out = "";
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c !== '"' && c !== "'" && c !== "`") continue;
    const end = stringEnd(text, i);
    out +=
      text.slice(from, i + 1) + " ".repeat(Math.max(0, end - i - 2)) + (end - i >= 2 ? text[end - 1] : "");
    from = end;
    i = end - 1;
  }
  return out + text.slice(from);
}

/** A value from `at` to where it ends: a `,` or `;` outside brackets, the bracket closing the one it's in, or its
 * line's end, unless the next line goes on with it (`.weight(.bold)`, an operator). */
export function valueAfter(code: string, at: number): Span | undefined {
  let depth = 0;
  let lines = 0;
  // A value may start on the line below its `=` (`titleSmall =`, then `TextStyle(`).
  let started = false;
  let i = at;
  for (; i < code.length; i++) {
    const c = code[i] ?? "";
    if (c !== "\n" && !/\s/.test(c)) started = true;
    if (c === '"' || c === "'" || c === "`") {
      i = stringEnd(code, i) - 1;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && (c === "," || c === ";")) break;
    else if (c === "\n") {
      if (++lines > MAX_VALUE_LINES) return undefined;
      if (depth === 0 && started && !GOES_ON.test(code.slice(i + 1, i + 200))) break;
    }
  }
  const value = trimmed(code, at, i);
  return value.end > value.start ? value : undefined;
}

/** A line going on with the value before it: a member (`.weight(.bold)`) or an operator. */
const GOES_ON = /^\s*(?:\.[A-Za-z_]|[?:+\-*/|&](?!\/))/;

/** A computed property's value: what its block gives, its `return` aside (`var tint: Color { return .white }`). */
export function blockValue(code: string, open: number): Span | undefined {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '"' || c === "'") i = stringEnd(code, i) - 1;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      const inner = trimmed(code, open + 1, i);
      const ret = /^return\s+/.exec(code.slice(inner.start, inner.end));
      return ret ? { start: inner.start + ret[0].length, end: inner.end } : inner;
    }
  }
  return undefined;
}

export function trimmed(code: string, start: number, end: number): Span {
  let s = start;
  let e = end;
  while (s < e && /\s/.test(code[s] ?? "")) s++;
  while (e > s && /\s/.test(code[e - 1] ?? "")) e--;
  return { start: s, end: e };
}
/** What a brace opens, written just before it: `enum ColorStudio: String`, `gray:`. */
export const BEFORE_BRACE = 200;

/** Whether the expression ending at `end` goes on past it: its next character, past spaces and blanked comments,
 * isn't one that ends it (`,`, `;`, a closing bracket, or the file's end), but a subscript, a member, a call or an
 * operator (`[1]`, `.slice(1)`, `?.[1]`, `&& { … }`). */
export function goesOn(code: string, end: number): boolean {
  let at = skipSpaces(code, end);
  // A type given it (`as const`, `satisfies Theme`) doesn't change the value.
  TYPE_GIVEN.lastIndex = at.next;
  const typed = TYPE_GIVEN.exec(code);
  if (typed) at = skipSpaces(code, at.next + typed[0].length);
  const next = code[at.next];
  if (next === undefined || ",;)]}".includes(next)) return false;
  // Without a `;`, a statement starting on the next line ends it (`export const …`).
  return !(at.newline && /[A-Za-z_$@]/.test(next));
}

/** The next character's offset past spaces and blanked comments from `from`, and whether a line ends before it. */
function skipSpaces(code: string, from: number): { next: number; newline: boolean } {
  let next = from;
  let newline = false;
  for (; next < code.length && /\s/.test(code[next] ?? ""); next++) if (code[next] === "\n") newline = true;
  return { next, newline };
}

/** A type given a value, whole: `as const`, `satisfies Theme`, `as Record<string, Scale<1>>` (names and commas in its
 * brackets, nested once). */
const TYPE_GIVEN =
  /(?:as|satisfies)\s+(?:const|[A-Za-z_$][\w$.]*(?:<[\w$.,\s[\]]*(?:<[\w$.,\s[\]]*>[\w$.,\s[\]]*)*>)?(?:\[\])*)(?![\w$])/y;

/** Where the brace opening at `open` closes, from the file's braces. */
export const closingBrace = (code: string, open: number) => scopesOf(code).closes.get(open);

/** Whether what's written before `at`, past spaces and blanked comments on the lines above, lets an entry start
 * there: the file's start, or a `{`, `,`, `(` or `[` before it. */
export function opensEntry(code: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && /\s/.test(code[i] ?? "")) i--;
  return i < 0 || "{,([".includes(code[i] ?? "");
}

/** Where the innermost brace holding `offset` opens. */
export function braceHolding(code: string, offset: number): number | undefined {
  const { braces } = scopesOf(code);
  // The last brace written before `offset` says which is open there: one opening is it, one closing its holder's.
  let [low, high] = [0, braces.length - 1];
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((braces[middle]?.at ?? 0) < offset) low = middle + 1;
    else high = middle - 1;
  }
  const holder = braces[high]?.holder;
  return holder === undefined || holder < 0 ? undefined : holder;
}

/** A brace written in the code: where, and where the innermost brace open just after it opens (-1 for none). */
interface BraceMark {
  at: number;
  holder: number;
}

/** A file's braces, in the order written, strings skipped, kept for the next entry in the file until
 * `forgetScopes`. */
function scopesOf(code: string): Scopes {
  const cached = scopeCache.get(code);
  if (cached) return cached;
  const braces: BraceMark[] = [];
  const closes = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === '"' || c === "'" || c === "`") i = stringEnd(code, i) - 1;
    else if (c === "{") {
      open.push(i);
      braces.push({ at: i, holder: i });
    } else if (c === "}") {
      const opened = open.pop();
      if (opened !== undefined) closes.set(opened, i);
      braces.push({ at: i, holder: open.at(-1) ?? -1 });
    }
  }
  const scopes = { braces, closes };
  scopeCache.set(code, scopes);
  return scopes;
}
/** A file's braces in the order written, and where each closes, by where it opens. */
interface Scopes {
  braces: BraceMark[];
  closes: Map<number, number>;
}
const scopeCache = new Map<string, Scopes>();

/** Lets go of the files' scopes, brackets and line starts, once a map's been read. */
export function forgetScopes(): void {
  scopeCache.clear();
  bracketCache.clear();
  lineStarts.clear();
}

/** Where the bracket opening `text`'s first `(` closes, or -1. */
export function closeOf(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") i = stringEnd(text, i) - 1;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/** The brackets open at `offset`, outermost first, as where each opens: from the file's brackets, indexed once while
 * a map is read, strings skipped, as `openBrackets` reads them. */
export function bracketsOpenAt(code: string, offset: number): number[] {
  const { marks, parents } = bracketsOf(code);
  // The last bracket written before `offset` says which is innermost there.
  let [low, high] = [0, marks.length - 1];
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((marks[middle]?.at ?? 0) < offset) low = middle + 1;
    else high = middle - 1;
  }
  const open: number[] = [];
  for (let at = marks[high]?.holder ?? -1; at >= 0; at = parents.get(at) ?? -1) open.push(at);
  return open.reverse();
}

/** A file's brackets in the order written, each with the innermost open just after it, and each opening's holder. */
function bracketsOf(code: string): { marks: BraceMark[]; parents: Map<number, number> } {
  const known = bracketCache.get(code);
  if (known) return known;
  const marks: BraceMark[] = [];
  const parents = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === '"' || c === "'" || c === "`") i = stringEnd(code, i) - 1;
    else if (c === "(" || c === "[" || c === "{") {
      parents.set(i, open.at(-1) ?? -1);
      open.push(i);
      marks.push({ at: i, holder: i });
    } else if (c === ")" || c === "]" || c === "}") {
      open.pop();
      marks.push({ at: i, holder: open.at(-1) ?? -1 });
    }
  }
  const brackets = { marks, parents };
  bracketCache.set(code, brackets);
  return brackets;
}
const bracketCache = new Map<string, { marks: BraceMark[]; parents: Map<number, number> }>();

/** The brackets open at each of the ascending `offsets`, outermost first, as where each opens: read in one pass
 * from `from`, strings skipped. */
export function openBrackets(code: string, offsets: number[], from = 0): number[][] {
  const open: number[] = [];
  const out: number[][] = [];
  for (let i = from; i < code.length && out.length < offsets.length; i++) {
    while (out.length < offsets.length && (offsets[out.length] ?? 0) <= i) out.push([...open]);
    const c = code[i];
    if (c === '"' || c === "'" || c === "`") i = stringEnd(code, i) - 1;
    else if (c === "(" || c === "[" || c === "{") open.push(i);
    else if (c === ")" || c === "]" || c === "}") open.pop();
  }
  while (out.length < offsets.length) out.push([...open]);
  return out;
}
