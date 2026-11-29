/**
 * What a line of code defines, and the value each definition is given, with where it's written: what an agent's map
 * is checked against. A map's entry is confirmed only by the value its definition is given, read whole (`surface =
 * Color(hex: 0x121212)`, `md: 16`, `<color name="accent">#3366CC</color>`), never by something else written nearby: a
 * comment, a neighbor's value, an argument of an unrelated call, a number in a sum. Colors are read with the readers a
 * code edit uses, so a confirmed value is one an edit can change.
 */

import path from "node:path";
import ts from "typescript";
import { assetReadings, callChannelReadings } from "../edit/color-channels.js";
import { hexReadings } from "../edit/color-hex.js";
import { type Color, showColor } from "../edit/color-value.js";
import { callArguments, type Language, languageOf } from "../edit/notation.js";
import { weightReadings } from "../edit/type-values.js";
import { colorOf } from "../frameworks/css-color.js";
import { type OpacityCall, opacityCallsAt, withOpacityRounded } from "../frameworks/swiftui-colors.js";
import type { ValueKind } from "./types.js";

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

/** A name a line defines, and where the value it's given is written. */
export interface Definition extends Span {
  name: string;
  /** Set for one appearance's color of a light and a dark given together, so the other isn't taken to be it too. */
  ofPair?: boolean;
  /** Set where the call it's an argument of says its number is hex: `byRGBHex(light: 0x2267F5)`. */
  hex?: boolean;
}

/** How many lines a value is read over. */
const MAX_VALUE_LINES = 40;

/** Skips the string starting at `at`, giving where it ends: a quote's own line, or a JavaScript template's close. */
function stringEnd(text: string, at: number): number {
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
function withoutStrings(text: string): string {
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

/** A name given a value with `=`: `let surface: Color =`, `val Purple40 =`, `primary =` as an argument, `const X =`. */
const ASSIGNED = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?::\s*[\w.<>?[\] ]{1,60}?\s*)?=(?![=>])/g;
/** A computed property: `var tint: Color {`. */
const COMPUTED = /\b(?:var|val)\s+([A-Za-z_$][\w$]*)\s*:\s*[\w.<>?]+\s*\{/g;
/** A call giving a color for each appearance by its arguments' labels, whatever it's called: `Color(light:dark:)`,
 * `DynamicColor(lightColor: .white, darkColor: .black)`, `DynamicColor(lightHex: 0xE4E4E4, darkHex: 0x050505)`,
 * `UIColor.byRGBHex(light: 0x2267F5, lightHighContrast: …, dark: …)`. One light and one dark, and none for
 * opacity, which neither color holds. */
function appearancePair(
  language: Language,
  code: string,
  span: Span,
  appearance?: "light" | "dark",
): ColorValue | undefined {
  const value = code.slice(span.start, span.end);
  const args = callArguments(value);
  if (!args || args.some((a) => a.label && OPACITY_LABEL.test(a.label))) return undefined;
  const one = (label: RegExp) => {
    const found = args.filter((a) => a.label && label.test(a.label));
    return found.length === 1 ? found[0] : undefined;
  };
  const light = one(PAIR_LABEL.light);
  const dark = one(PAIR_LABEL.dark);
  const callee = CALLEE_NAME.exec(value)?.[0] ?? "";
  // A call of a color, not anything given a light and a dark (`Point(light: …, dark: …)`).
  if (!light || !dark || !COLOR_CALLEE.test(callee)) return undefined;
  const colorsOf = (arg: { label?: string; value: string; start: number }) => {
    const at = { start: span.start + arg.start, end: span.start + arg.start + arg.value.length };
    // A bare number is a color where the call or its label says hex: `lightHex: 0xE4E4E4`, `byRGBHex(light: …)`.
    const isHex = HEX_NUMBER.test(arg.value) && /hex/i.test(`${callee} ${arg.label ?? ""}`);
    return isHex ? hexNumberColors(language, code, at) : colorsWritten(language, code, at);
  };
  const colors = { light: colorsOf(light), dark: colorsOf(dark) };
  // A side given as another color's name is that one's: `UIColor(light: .gray70, dark: .gray60)`.
  const side = appearance === "dark" ? dark : appearance === "light" ? light : undefined;
  if (appearance && side && colors[appearance].length === 0 && NAME.test(side.value)) {
    const start = span.start + side.start;
    return { name: side.value.replace(/^\./, ""), start, end: start + side.value.length, ofPair: true };
  }
  return colors.light.length > 0 || colors.dark.length > 0 ? colors : undefined;
}

/** Labels giving a color for one appearance: `light:`, `lightColor:`, `lightHex:`, `darkMode:`. */
const PAIR_LABEL = { light: /^(?:light|any)(?:Mode|Color|Hex)?$/, dark: /^dark(?:Mode|Color|Hex)?$/ };
/** A call that makes a color: one named for it (`DynamicColor`, `UIColor.byRGBHex`), or `.init` where a color is
 * expected. */
const COLOR_CALLEE = /color|^\.init$/i;
/** A call's name, up to its parenthesis: `DynamicColor`, `UIColor.byRGBHex`. */
const CALLEE_NAME = /^\.?[A-Za-z_][\w.]*(?=\()/;

/** A hex number's readings as a color, where the code says it's one. */
function hexNumberColors(language: Language, code: string, span: Span): Found<Color>[] {
  const text = code.slice(span.start, span.end);
  return hexReadings({ text, kind: "literal", language, fileText: text }).map((r) => ({
    value: r.value,
    ...span,
    kind: "literal" as const,
  }));
}

/** A Swift `switch` case and the value it gives: `case .title1: return 28`, `case .titleLarge: 31.0`. */
const SWITCH_CASE = /^\s*case\s+(\.[A-Za-z_]\w*(?:\s*,\s*\.[A-Za-z_]\w*)*)\s*:\s*(return\s+)?(?=\S)/;

/** A Swift `switch` case alone on its line, its value below: `case .editorHeading:`. */
const CASE_ALONE = /^\s*case\s+(\.[A-Za-z_]\w*(?:\s*,\s*\.[A-Za-z_]\w*)*)\s*:\s*$/;

/** The value line `line + 1` returns, when that's all it does and all the case does: the line after starts another
 * case, the default, or the switch's end. */
function returnedBelow(code: string, line: number): Span | undefined {
  const below = lineAt(code, line + 1);
  const statement = below && /^\s*return\s+/.exec(code.slice(below.start, below.end));
  if (!below || !statement) return undefined;
  const value = valueAfter(code, below.start + statement[0].length);
  if (!value || code.slice(value.end, below.end).replace(/^\s*;?\s*/, "") !== "") return undefined;
  const next = code.slice(below.end + 1).match(/^(?:[ \t]*\n)*[ \t]*(\S.*)?/)?.[1] ?? "";
  return /^(?:case\b|default\b|@unknown\b|\})/.test(next) ? value : undefined;
}

/** A Kotlin property whose value its getter gives, on lines of their own below: `val Blossom20`, then
 * `@Composable`, then `get() = colorResource(R.color.blossom20)`. */
const GETTER_PROPERTY =
  /^\s*(?:(?:public|internal|private|override)\s+)*val\s+([A-Za-z_]\w*)\s*(?::\s*[\w.<>?]+\s*)?$/;
/** How many lines below the property its getter may start, past its annotations. */
const MAX_GETTER_LINES = 4;

/** The value a getter below `from` gives, `get() = …`, past annotation lines only. */
function getterValue(code: string, from: number): Span | undefined {
  let at = from;
  for (let i = 0; i < MAX_GETTER_LINES && at < code.length; i++) {
    const end = code.indexOf("\n", at + 1);
    const line = code.slice(at + 1, end === -1 ? code.length : end);
    const get = /^\s*get\(\)\s*=\s*/.exec(line);
    if (get) return valueAfter(code, at + 1 + get[0].length);
    if (!/^\s*@[A-Za-z_][\w.]*(?:\([^)]*\))?\s*$/.test(line)) return undefined;
    at = end === -1 ? code.length : end;
  }
  return undefined;
}

/** A key given a value: `surface:` and `"surface":` in JavaScript and JSON, `color:` in CSS, `0.5:` in a scale. */
const KEYED = /(?<![\w$.-])(?:(["'])([^"'\n]+)\1|([A-Za-z_$-][\w$-]*|\d+(?:\.\d+)?(?![\w.])))\s*:(?!:)/g;
/** An Android style's opening tag: `<style name="H1" parent="…">`. */
const STYLE_OPEN = /<style\b[^>]*\bname\s*=\s*(["'])(?<name>.+?)\1[^>]*>/g;
/** An Android resource: `<color name="accent">#FF3366CC</color>`, `<dimen name="md">16dp</dimen>`. */
const RESOURCE =
  /<(?:color|dimen|integer|item)\b[^>]*\bname\s*=\s*(["'])(?<name>.+?)\1[^>]*>(?<value>[^<]*)</y;
/** Where a resource's tag opens. */
const RESOURCE_OPENING = /<(?:color|dimen|integer|item)\b/g;

/** The definitions written on line `line` of `code`, whose comments are blanked, each with its value. */
export function definitionsAt(code: string, line: number, language: Language): Definition[] {
  const span = lineAt(code, line);
  if (!span) return [];
  const written = code.slice(span.start, span.end);
  // A definition is never in a string (`"x = Color.white;"`); a resource's tag is all written in its file's strings.
  const text = language === "xml" ? written : withoutStrings(written);
  const out: Definition[] = [];
  if (language === "xml") {
    // A style, its items to its end: `<style name="H1">`, then `<item name="android:textSize">24sp</item>`.
    for (const m of text.matchAll(STYLE_OPEN)) {
      const open = span.start + (m.index ?? 0) + m[0].length;
      // A self-closing style (`<style name="Empty" parent="Base"/>`) has no items of its own.
      const close = m[0].endsWith("/>") ? open : code.indexOf("</style>", open);
      if (close !== -1) out.push({ name: m.groups?.name ?? "", ...trimmed(code, open, close) });
    }
    // A resource opening on the line, its value there or on the lines below: `<dimen name="md">\n  16dp\n</dimen>`.
    for (const opening of text.matchAll(RESOURCE_OPENING)) {
      RESOURCE.lastIndex = span.start + (opening.index ?? 0);
      const m = RESOURCE.exec(code);
      if (!m) continue;
      const written = m.groups?.value ?? "";
      const end = m.index + m[0].length - 1;
      out.push({ name: m.groups?.name ?? "", ...trimmed(code, end - written.length, end) });
    }
    return out;
  }
  const add = (name: string, value: Span | undefined) => {
    if (value && !out.some((d) => d.start === value.start)) out.push({ name, ...value });
  };
  if (language === "swift" || language === "kotlin")
    for (const m of text.matchAll(COMPUTED))
      add(m[1] ?? "", blockValue(code, span.start + (m.index ?? 0) + m[0].length - 1));
  // A Swift `switch` case giving a value: `case .title1: return 28`, `case .a, .b: 12.0`.
  if (language === "swift") {
    const switched = SWITCH_CASE.exec(text);
    const after = switched && valueAfter(code, span.start + switched[0].length);
    // Only a case that's its value whole: not one that runs statements first (`let size = 28; return …`).
    const rest = after ? code.slice(after.end, span.end).replace(/^\s*;?\s*/, "") : "";
    // Without `return`, a case gives its value only in a switch that's a value itself (`return switch self {`, a
    // getter's whole body); elsewhere it's a statement, whose value is dropped.
    const written = after ? code.slice(after.start, after.end) : "";
    const statement =
      /^(?:let|var|if|guard|switch|for|while)\b/.test(written) ||
      (!switched?.[2] && !isSwitchValue(code, span.start));
    // And the case ends there: the next line starts another, or the switch's end.
    const next = code.slice(span.end + 1).match(/^(?:[ \t]*\n)*[ \t]*(\S.*)?/)?.[1] ?? "";
    const ends = /^(?:case\b|default\b|@unknown\b|\})/.test(next);
    const value = after && rest === "" && !statement && ends ? after : undefined;
    // A case whose value is returned on the line below it, alone: `case .editorHeading:` then `return UIFont…`.
    const alone = switched ? undefined : CASE_ALONE.exec(text);
    const returned = alone ? returnedBelow(code, line) : undefined;
    // Each of the case's names gives the value: `case .a, .b: 12`.
    const names = (switched ?? alone)?.[1] ?? "";
    for (const found of [value, returned])
      if (found) for (const name of names.split(",")) out.push({ name: name.trim().slice(1), ...found });
  }
  if (language === "kotlin") {
    const getter = GETTER_PROPERTY.exec(text);
    if (getter) add(getter[1] ?? "", getterValue(code, span.end));
  }
  if (language !== "css" && language !== "json")
    for (const m of text.matchAll(ASSIGNED))
      add(m[1] ?? "", valueAfter(code, span.start + (m.index ?? 0) + m[0].length));
  // Swift's argument labels give a value too: `ColorPalette(accent: .blue, contrastingLabel: .white)`.
  const opens = language === "swift" ? /[{,;([]$/ : /[{,;]$/;
  if (language !== "kotlin")
    for (const m of text.matchAll(KEYED)) {
      // A key starts an entry, an argument or a CSS declaration: after `{`, `,`, `;` or at its line's start (in Swift,
      // after `(` or `[` too), not a ternary's `:` or a type's.
      const before = code.slice(span.start, span.start + (m.index ?? 0)).trimEnd();
      if (before !== "" && !opens.test(before)) continue;
      // At its line's start, the lines above end an entry or open the object: not a ternary going on (`flag ?`).
      if (before === "" && (language === "js" || language === "json") && !opensEntry(code, span.start))
        continue;
      // A quoted key's name is read from the code, its strings being blanked where definitions are looked for.
      const at = m.index ?? 0;
      // An unquoted number is the key JavaScript makes of it: `1.0:` is `1`.
      const unquoted = m[3] ?? "";
      const name =
        m[2] === undefined
          ? /^\d/.test(unquoted) && (language === "js" || language === "json")
            ? String(Number(unquoted))
            : unquoted
          : written.slice(at + 1, at + 1 + m[2].length);
      const value = valueAfter(code, span.start + at + m[0].length);
      // A parameter's default, `cornerRadius: CGFloat = 4`, is its `=` definition's, read already.
      if (value && out.some((d) => d.name === name && d.start >= value.start && d.start <= value.end))
        continue;
      add(name, value);
    }
  return out.sort((a, b) => a.start - b.start);
}

/** How many lines above the map's line the definition holding it is looked for. */
const MAX_ABOVE = 8;

/** The definition the map means at line `line`: one of `names` (the reference's last name, then the one before it:
 * `badge` for `FrameConfig.badge.cornerRadius`) defined there, or holding the line from a few lines above (a
 * computed property's body, a style object's `fontSize: 20,`), or the line's one definition when it's named for what
 * the map names (`title` for `scaledTitle`). None when that can't be told. */
export function definitionAt(
  code: string,
  line: number,
  language: Language,
  names: string[],
  appearance?: "light" | "dark",
): Definition | undefined {
  const span = lineAt(code, line);
  if (!span) return undefined;
  const own = definitionsAt(code, line, language);
  for (const name of names) {
    const named = own.filter((d) => d.name === name || d.name.replace(/^--/, "") === name);
    // Two of the name on one line (`light: { text: … }, dark: { text: … }`): which one is meant can't be told.
    if (named.length > 0) return named.length === 1 ? named[0] : undefined;
  }
  // The line's own text, without its indent: what a definition above holds.
  const text = trimmed(code, span.start, span.end);
  for (let above = line - 1; above >= Math.max(1, line - MAX_ABOVE); above--) {
    const holding = definitionsAt(code, above, language).filter(
      (d) =>
        d.start <= text.start &&
        d.end >= text.end &&
        (names.includes(d.name) || related(d.name, names[0] ?? "", appearance)),
    );
    const [held] = holding;
    if (holding.length === 1 && held) return appearanceArgument(code, line, held, appearance) ?? held;
  }
  // The line's own definitions, not those within one's value (`hex:` in `surface = Color(hex: 0x121212)`).
  const top = own.filter((d) => !own.some((o) => o !== d && o.start <= d.start && d.end <= o.end));
  const [only] = top;
  const [name = ""] = names;
  return top.length === 1 && only && related(only.name, name, appearance) ? only : undefined;
}

/** Labels giving a color for one appearance: `light:`, `lightMode:`, `darkColor:`. */
const APPEARANCE_LABEL = { light: /^(?:light|any)(?:Mode|Color)?$/, dark: /^dark(?:Mode|Color)?$/ };
/** An opacity given beside the colors (`lightModeAlpha: 0.32`), which neither color holds. */
const OPACITY_LABEL = /alpha|opacity/i;

/** The argument on line `line` giving `held`'s color for `appearance`, as `lightMode: .red_800,` does in a
 * `SemanticColor("danger", lightMode: .red_800, darkMode: .red_300)` written over several lines: one of the call's
 * own arguments, the call being all of `held`'s value. None when an opacity is given beside it, or a call after it
 * (`.opacity(0.5)`) changes it. */
function appearanceArgument(
  code: string,
  line: number,
  held: Definition,
  appearance: "light" | "dark" | undefined,
): Definition | undefined {
  const span = lineAt(code, line);
  const args = callArguments(code.slice(held.start, held.end));
  if (!appearance || !span || !args || args.some((a) => a.label && OPACITY_LABEL.test(a.label)))
    return undefined;
  const given = args.filter((a) => {
    const at = held.start + a.start;
    return a.label && APPEARANCE_LABEL[appearance].test(a.label) && at >= span.start && at < span.end;
  });
  const [only] = given;
  if (given.length !== 1 || !only?.label) return undefined;
  const start = held.start + only.start;
  // A bare number is a color where the call or its label says hex: `UIColor.byRGBHex(light: 0x2267F5, …)`.
  const callee = CALLEE_NAME.exec(code.slice(held.start, held.end))?.[0] ?? "";
  const hex = COLOR_CALLEE.test(callee) && /hex/i.test(`${callee} ${only.label}`);
  return { name: only.label, start, end: start + only.value.length, ofPair: true, ...(hex && { hex: true }) };
}

/** Whether one name is or holds the other, however it's cased, as `h1` is `H1`, `scaledTitle` holds `title`, or
 * `surfaceDark` the dark `surface`, but not its light one. */
function related(defined: string, name: string, appearance?: "light" | "dark"): boolean {
  // A private constant's underscore isn't part of the name: `_background` is the one `themedBackground` is made of.
  const a = defined.replace(/^_+/, "").toLowerCase();
  const b = name.toLowerCase();
  // The same name written otherwise (`h1` for `H1`, `_surface` for `surface`) is the one.
  if (a === b) return true;
  if (!(a.includes(b) || b.includes(a))) return false;
  const rest = a.replace(b, "");
  return rest === "dark" ? appearance === "dark" : rest === "light" ? appearance !== "dark" : true;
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
function blockValue(code: string, open: number): Span | undefined {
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

function trimmed(code: string, start: number, end: number): Span {
  let s = start;
  let e = end;
  while (s < e && /\s/.test(code[s] ?? "")) s++;
  while (e > s && /\s/.test(code[e - 1] ?? "")) e--;
  return { start: s, end: e };
}

/** What a color definition's value is: a color written in place (each of its readings, for eight hex digits whose
 * opacity may be first or last), a light and a dark one, or another color's name, in Swift with opacity calls
 * after it (`Palette.grey.withAlphaComponent(0.6)`). */
/** A color found, with each way it may be written when it's worked out with opacity that isn't a whole byte. */
export type FoundColor = Found<Color> & { writtenAs?: string[] };

export type ColorValue =
  | { colors: FoundColor[] }
  | { light: Found<Color>[]; dark: Found<Color>[] }
  | { name: string; start: number; end: number; opacity?: OpacityCall[]; ofPair?: boolean };

/** The colors SwiftUI and Compose name that are the same everywhere (`.white`, `Color.Black`, `.clear`), not the
 * platform's adapting ones (`.red`, `.secondary`). */
const NAMED_COLORS: Record<string, string> = {
  white: "#ffffff",
  black: "#000000",
  clear: "#00000000",
  transparent: "#00000000",
};
const NAMED_COLOR = /^(?:(?:UI|NS)?Color)?\.(white|black|clear|White|Black|Transparent)$/;
/** Calls that make a color, whose arguments are its value. */
const COLOR_CALL =
  /^(?:\.init|(?:UI|NS)?Color(?:\.init)?|Color\.(?:rgb|argb|hex|fromRGBO?|fromARGB)|rgba?|hsla?)\(/;
const HEX = /^#[0-9a-fA-F]{3,8}$/;
const HEX_NUMBER = /^0[xX][0-9a-fA-F]+$/;
/** Another color's name: `Purple40`, `.brand`, `Color.brand`, `colors.primary`. */
const NAME = /^\.?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
/** An opacity call after a color: `.withAlphaComponent(0.6)`, `.opacity(0.5)`. */
const OPACITY_CALL = /\.(?:withAlphaComponent|opacity)\(/;
/** Compose's copy of a color at an opacity of its own: `Blue50.copy(alpha = .5f)`. */
const ALPHA_COPY = /^([A-Za-z_][\w.]*)\.copy\(\s*alpha\s*=\s*(\d*\.?\d+)f?\s*\)$/;
/** A light and a dark color given together: `Color(light: …, dark: …)`. */
const PAIR = /^(?:\.init|(?:UI|NS)?Color(?:\.init)?)\(\s*(?:light|any)\s*:/;

/** An asset catalog color by the symbol Xcode generates for it: `UIColor(resource: .blue500Light)`,
 * `Color(ColorResource.brand)`. */
const XCODE_SYMBOL =
  /^(?:UI|NS)?Color\(\s*(?:resource\s*:\s*(?:ColorResource)?|ColorResource)\.([A-Za-z_]\w*)\s*\)$/;
/** An asset catalog color by the symbol SwiftGen generates for it: `Asset.Colors.Base.bone.color`,
 * `Color(asset: Asset.Colors.bone)`. */
const SWIFTGEN_SYMBOL =
  /^(?:Asset\.Colors((?:\.\w+)+)\.(?:color|swiftUIColor)|(?:UI|NS)?Color\(\s*asset\s*:\s*Asset\.Colors((?:\.\w+)+)\s*\))$/;
/** The asset symbol a color is written as, whole, with the folders SwiftGen names it under: `blue500Light` in
 * `UIColor(resource: .blue500Light)`, `/Base/bone` in `Asset.Colors.Base.bone.color`. A bare
 * `Color(.red)` may be the platform's, so a call says it's a resource. */
function assetSymbol(value: string): string | undefined {
  const swiftgen = SWIFTGEN_SYMBOL.exec(value);
  const path = swiftgen?.[1] ?? swiftgen?.[2];
  // SwiftGen's are the asset's whole path in its catalog: `/Base/bone`.
  return path ? path.replace(/\./g, "/") : XCODE_SYMBOL.exec(value)?.[1];
}

/** Compose's call for a color resource, the whole value: `colorResource(R.color.blossom20)`, `colorResource(id = …)`. */
const COLOR_RESOURCE = /^colorResource\(\s*(?:id\s*=\s*)?R\.color\.(\w+)\s*\)$/;
/** An Android color resource's name, as another resource gives it: `@color/blue_500`. */
const ANDROID_COLOR_NAME = /^@color\/(\w+)$/;

/** The color value written whole from `span.start` to `span.end` of `code` in `file`. */
export function colorValue(
  file: string,
  code: string,
  span: Span,
  appearance?: "light" | "dark",
): ColorValue | undefined {
  const language = languageOf(file);
  if (!language) return undefined;
  if (isAssetCatalog(file)) return { colors: assetColor(code, span, appearance) };
  const value = code.slice(span.start, span.end);
  const pair = appearancePair(language, code, span, appearance);
  if (pair) return pair;
  if (PAIR.test(value) && closeOf(value) === value.length - 1) {
    const labelled = (label: RegExp) => {
      const m = label.exec(value);
      return m ? valueAfter(code, span.start + m.index + m[0].length) : undefined;
    };
    const light = labelled(/\b(?:light|any)\s*:\s*/);
    const dark = labelled(/\bdark\s*:\s*/);
    if (!light || !dark) return undefined;
    return { light: colorsWritten(language, code, light), dark: colorsWritten(language, code, dark) };
  }
  const colors =
    "hex" in span && span.hex && HEX_NUMBER.test(value)
      ? hexNumberColors(language, code, span)
      : colorsWritten(language, code, span);
  if (colors.length > 0) return { colors };
  // An Android resource written as another's name: `<color name="primary">@color/blue_500</color>`.
  if (language === "xml" && ANDROID_COLOR_NAME.test(value))
    return { name: value, start: span.start, end: span.end };
  // Compose's color of a resource: `colorResource(R.color.blossom20)` is that resource's.
  const resource = language === "kotlin" ? COLOR_RESOURCE.exec(value)?.[1] : undefined;
  if (resource) return { name: `@color/${resource}`, start: span.start, end: span.end };
  // An asset catalog's color by the symbol generated for it: `UIColor(resource: .blue500Light)`.
  const symbol = language === "swift" ? assetSymbol(value) : undefined;
  if (symbol) return { name: `asset:${symbol}`, start: span.start, end: span.end };
  if (NAME.test(value) && !NAMED_COLOR.test(value))
    return { name: value.replace(/^\./, ""), start: span.start, end: span.end };
  if (language === "swift") return nameWithOpacity(value, span) ?? literalWithOpacity(code, span);
  if (language === "kotlin") return nameWithAlphaCopy(value, span);
  return undefined;
}

/** A color written whole with opacity calls after it, and nothing else: `Color(hex: "aeaec0").opacity(0.4)`. It's
 * that color at the opacity the calls give, rounded either way; its place is the color's, which an edit refuses,
 * since the value there isn't the whole of it. */
function literalWithOpacity(code: string, span: Span): ColorValue | undefined {
  const value = code.slice(span.start, span.end);
  const first = OPACITY_CALL.exec(value)?.index;
  if (first === undefined || first === 0) return undefined;
  const { calls, end } = opacityCallsAt(value, first);
  if (end !== value.length) return undefined;
  const color = trimmed(code, span.start, span.start + first);
  const colors = colorsWritten("swift", code, color).map((found) => {
    const { value, writtenAs } = withOpacityRounded(showColor(found.value), calls);
    return { ...found, value: fromHex(value), writtenAs };
  });
  return colors.length > 0 ? { colors } : undefined;
}

/** Compose's color as another's at an opacity of its own, and nothing else: `Blue50.copy(alpha = .5f)`. */
function nameWithAlphaCopy(value: string, span: Span): ColorValue | undefined {
  const copy = ALPHA_COPY.exec(value);
  if (!copy || NAMED_COLOR.test(copy[1] ?? "")) return undefined;
  const opacity = Number(copy[2]);
  return { name: copy[1] ?? "", start: span.start, end: span.end, opacity: [{ sets: true, opacity }] };
}

/** Another color's name with opacity calls after it, and nothing else: `Palette.grey.withAlphaComponent(0.6)`. */
function nameWithOpacity(value: string, span: Span): ColorValue | undefined {
  const first = OPACITY_CALL.exec(value)?.index;
  if (first === undefined) return undefined;
  // The name may end a line, with its opacity on the next.
  const name = value.slice(0, first).trimEnd();
  if (!NAME.test(name) || NAMED_COLOR.test(name)) return undefined;
  const { calls, end } = opacityCallsAt(value, first);
  if (end !== value.length) return undefined;
  return { name: name.replace(/^\./, ""), start: span.start, end: span.end, opacity: calls };
}

/** The readings of a color written whole: nothing before or after it, like `.opacity(0.5)`, changes it. */
function colorsWritten(language: Language, code: string, span: Span): Found<Color>[] {
  const value = code.slice(span.start, span.end);
  const found = (readings: { value: Color }[], at: Span, kind: ValueKind) =>
    readings.map((r) => ({ value: r.value, ...at, kind }));
  // Each value is read as its own text: reading the file's other colors for it would make many values quadratic.
  const reading = (text: string, kind: "literal" | "expression") => ({
    text,
    kind,
    language,
    fileText: text,
  });
  const named = NAMED_COLOR.exec(value)?.[1];
  if (named) return found([{ value: fromHex(NAMED_COLORS[named.toLowerCase()] ?? "") }], span, "expression");
  if (HEX.test(value) && (language === "css" || language === "xml"))
    return found(hexReadings(reading(value, "literal")), span, "literal");
  if (language === "swift" && HEX_NUMBER.test(value) && isCaseRawValue(code, span))
    return found(hexReadings(reading(value, "literal")), span, "literal");
  const unquoted = /^(["'])(.*)\1$/s.exec(value)?.[2];
  if (unquoted !== undefined) {
    const inner = { start: span.start + 1, end: span.end - 1 };
    if (HEX.test(unquoted)) return found(hexReadings(reading(unquoted, "literal")), inner, "literal");
    if (language === "swift" && BARE_HEX.test(unquoted) && isPaletteCase(code, span))
      return found(hexReadings(reading(`#${unquoted}`, "literal")), inner, "literal");
    const css =
      language === "js" || language === "css" || language === "json" ? cssColor(unquoted) : undefined;
    return css ? found([{ value: css }], inner, /^[a-z]+$/i.test(unquoted) ? "literal" : "expression") : [];
  }
  if (language === "css") {
    const css = cssColor(value);
    return css ? found([{ value: css }], span, "expression") : [];
  }
  // The edit readers read a call only when it's the whole value: `Color(…).opacity(0)` is no color they read.
  if (!COLOR_CALL.test(value)) return [];
  const readings = [
    ...hexReadings(reading(value, "expression")),
    ...callChannelReadings(reading(value, "expression")),
  ];
  // An opacity the reading doesn't hold (`Color(hex: 0xFFFFFF, opacity: 0)`) makes it another color.
  if (/\b(?:opacity|alpha)\s*[:=]/.test(value) && readings.every((r) => r.value.alpha === undefined))
    return [];
  return found(readings, span, "expression");
}

/** A hex color's digits without its `#`, as a palette enum's raw values give them: `"4f092a"`. */
const BARE_HEX = /^(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
/** What a brace opens, written just before it: `enum ColorStudio: String`, `gray:`. */
const BEFORE_BRACE = 200;
/** A Swift enum with string raw values, ending where its brace opens: `enum ColorStudio: String`. */
const STRING_ENUM = /\benum\s+(\w+)\s*:\s*(?:Swift\.)?String\b[^{};"']*$/;
/** An object's key, ending where its value's brace opens: `gray: `, `'blue-gray': `; not a ternary's `? gray :`. */
const KEY_BEFORE = /[,{]\s*(["']?)([\w$-]+)\1\s*:\s*$/;

/** Whether `span` is a case's raw value in a string enum named for colors, `"4f092a"` in `case pink90 = "4f092a"`
 * of `enum ColorStudio: String`, whose raw values are hex digits without a `#`. Out of such an enum, six digits are
 * as likely an identifier as a color. */
function isPaletteCase(code: string, span: Span): boolean {
  if (!isCaseRawValue(code, span)) return false;
  const brace = braceHolding(code, span.start);
  if (brace === undefined) return false;
  const name = STRING_ENUM.exec(code.slice(Math.max(0, brace - BEFORE_BRACE), brace))?.[1];
  return name !== undefined && wordsOf(name).some((word) => /^(?:colou?rs?|palettes?)$/i.test(word));
}

/** A name's words, split where its case changes: `Color`, `Studio` in `ColorStudio`; `Protocol`, `Ordering` in
 * `ProtocolOrdering`. */
const wordsOf = (name: string) => name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? [];

/** The key whose object holds `offset`: `gray` for the `50` in `gray: { 50: … }`. */
export function keyHolding(code: string, offset: number): string | undefined {
  const brace = braceHolding(code, offset);
  if (brace === undefined) return undefined;
  // Not an object something goes on from (`{ 50: … }[50]`): the value isn't the object.
  const close = closingBrace(code, brace);
  if (close === undefined || goesOn(code, close + 1)) return undefined;
  return KEY_BEFORE.exec(code.slice(Math.max(0, brace - BEFORE_BRACE), brace))?.[2];
}

/** The name the object holding `offset` is given, by a key or an assignment: `spacing` for the `1` in
 * `spacing = { 1: 4 }` or `spacing: { 1: 4 }`; none for one that's an array's element (`[0, { 1: 4 }]`). */
export function ownerHolding(code: string, offset: number): string | undefined {
  const brace = braceHolding(code, offset);
  if (brace === undefined) return undefined;
  // Not an object something goes on from (`{ 1: 4 }[1]`): the value isn't the object.
  const close = closingBrace(code, brace);
  if (close === undefined || goesOn(code, close + 1)) return undefined;
  return namedBefore(code, brace);
}

/** Whether `at` of the JavaScript or TypeScript `file` is outside its values: in a type (`type Theme = { spacing:
 * [0, 4] }`, an interface, an annotation) or a regex or template literal, as TypeScript itself parses the file. */
export function outsideValues(file: string, code: string, at: number): boolean {
  const spans = typeSpansOf(file, code);
  // The last type starting at or before `at`: types don't overlap, the outermost being kept.
  let [low, high] = [0, spans.length - 1];
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((spans[middle]?.[0] ?? 0) <= at) low = middle + 1;
    else high = middle - 1;
  }
  const span = spans[high];
  return span !== undefined && at < span[1];
}

/** Where a file's types and regex and template literals are, outermost only, in the order written: found once while
 * a map is read. */
function typeSpansOf(file: string, code: string): [number, number][] {
  const kind = SCRIPT_KINDS[path.extname(file).toLowerCase()] ?? ts.ScriptKind.TS;
  const byKind = typeSpanCache.get(code) ?? new Map<ts.ScriptKind, [number, number][]>();
  typeSpanCache.set(code, byKind);
  const known = byKind.get(kind);
  if (known) return known;
  const source = parsed(file, code, kind);
  // A file TypeScript can't parse (nested past its stack) is read as holding no values: none confirmed there.
  if (!source) {
    byKind.set(kind, [[0, code.length]]);
    return [[0, code.length]];
  }
  const spans: [number, number][] = [];
  // Without recursion, for an expression of thousands of terms (`1 + 1 + …`) is as deep as it's long.
  const stack: ts.Node[] = [source];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (node !== source && holdsNoValues(node)) spans.push([node.getStart(source), node.getEnd()]);
    else {
      const children: ts.Node[] = [];
      ts.forEachChild(node, (child) => {
        children.push(child);
      });
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i] as ts.Node);
    }
  }
  byKind.set(kind, spans);
  return spans;
}
const typeSpanCache = new Map<string, Map<ts.ScriptKind, [number, number][]>>();

/** The names a binding gives: `fonts`, or each in `{ fonts, sizes: [a] }`. */
function bindingNames(binding: ts.BindingName): string[] {
  const names: string[] = [];
  const stack: ts.BindingName[] = [binding];
  for (let at = stack.pop(); at; at = stack.pop()) {
    if (ts.isIdentifier(at)) names.push(at.text);
    else for (const element of at.elements) if (!ts.isOmittedExpression(element)) stack.push(element.name);
  }
  return names;
}

/** The member a family is written as, from where it starts to where it ends, by its names as JavaScript reads them:
 * `['fonts', 'bold']` for `fonts.bold` or `fonts['bold']`, `'\u0061'` read as `a`. None for anything but an owner's
 * member read whole. */
export function memberAt(file: string, code: string, span: Span): string[] | undefined {
  const source = parsed(file, code, kindOf(file));
  // Among the members ending there, the one starting there: few end at one place, so few starts are found.
  const node =
    source &&
    membersOf(source)
      .get(span.end)
      ?.find((member) => member.getStart(source) === span.start);
  return node ? memberNames(node) : undefined;
}

/** A file's member reads (`fonts.bold`, `fonts['bold']`) by where each ends, found once. */
function membersOf(source: ts.SourceFile): Map<number, ts.Expression[]> {
  const known = memberSpans.get(source);
  if (known) return known;
  const members = new Map<number, ts.Expression[]>();
  const stack: ts.Node[] = [source];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const ending = members.get(node.getEnd());
      if (ending) ending.push(node);
      else members.set(node.getEnd(), [node]);
    }
    ts.forEachChild(node, (child) => {
      stack.push(child);
    });
  }
  memberSpans.set(source, members);
  return members;
}
const memberSpans = new WeakMap<ts.SourceFile, Map<number, ts.Expression[]>>();

/** An owner's member chain's names, outermost last, past what only types its parts: `(fonts).group['bold']!` is
 * `fonts`, `group`, `bold`. */
function memberNames(node: ts.Expression): string[] | undefined {
  // From the outermost member in to the owner, in a loop: a chain may be thousands of members long.
  const names: string[] = [];
  for (let at: ts.Expression = node; ; ) {
    if (typesOnly(at)) at = at.expression;
    else if (ts.isIdentifier(at)) {
      names.push(at.text);
      return names.reverse();
    } else if (ts.isPropertyAccessExpression(at)) {
      names.push(at.name.text);
      at = at.expression;
    } else if (ts.isElementAccessExpression(at)) {
      const key = at.argumentExpression;
      if (ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) names.push(key.text);
      else if (ts.isNumericLiteral(key)) names.push(String(Number(key.text)));
      else return undefined;
      at = at.expression;
    } else return undefined;
  }
}

/** Where a JavaScript or TypeScript file imports a name from: its module, and the name exported there (`default` for
 * a default import). None for a name it doesn't import, or imports all of (`* as fonts`). */
export function importedName(
  file: string,
  code: string,
  name: string,
): { module: string; name: string } | undefined {
  const source = parsed(file, code, kindOf(file));
  return source ? factsOf(source).imports.get(name) : undefined;
}

/** What a JavaScript or TypeScript file imports: each name it imports by its module and export, and the modules it
 * imports whole (`* as fonts`). */
export function importsOf(
  file: string,
  code: string,
):
  | { named: Map<string, { module: string; name: string }>; whole: Set<string>; dynamic: boolean }
  | undefined {
  const source = parsed(file, code, kindOf(file));
  if (!source) return undefined;
  const { imports, whole, dynamic } = factsOf(source);
  return { named: imports, whole, dynamic };
}

/** Whether a JavaScript or TypeScript file binds `name` once and only reads its members: nothing binds the name again, assigns or changes
 * it or its members, deletes from it, calls its methods, spreads it, or hands it or a member on bare (`Object.assign(
 * fonts, …)`, `const other = fonts`). */
export function onlyReadIn(file: string, code: string, name: string): boolean {
  const source = parsed(file, code, kindOf(file));
  return source !== undefined && onlyRead(source, name);
}

function onlyRead(source: ts.SourceFile, name: string): boolean {
  const facts = factsOf(source);
  return facts.bindings.get(name) === 1 && !facts.touched.has(name);
}

/** What a file does with its names, found once: how often each is bound, which are touched otherwise than read as an
 * owner's member, and what it imports. */
function factsOf(source: ts.SourceFile): FileFacts {
  const known = facts.get(source);
  if (known) return known;
  const bindings = new Map<string, number>();
  const touched = new Set<string>();
  const reads = new Map<string, string[][]>();
  const imports = new Map<string, { module: string; name: string }>();
  const whole = new Set<string>();
  let dynamic = false;
  // Each node with whether it's in an assignment's target (`fonts.bold = …`, `for ([fonts.bold] of …)`).
  const stack: [ts.Node, boolean][] = [[source, false]];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const [node, inTarget] = next;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.importClause) {
      const module = node.moduleSpecifier.text;
      const clause = node.importClause;
      const importing = (local: string, name: string) => imports.set(local, { module, name });
      if (clause.name) importing(clause.name.text, "default");
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings))
        for (const element of clause.namedBindings.elements)
          importing(element.name.text, (element.propertyName ?? element.name).text);
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) whole.add(module);
    }
    // `import(…)`, `require(…)` and `import x = require(…)` take a module whole under any name: the one a literal
    // path names (`require('./logo.png')`), or, for a path worked out as it runs, any.
    const taken =
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        ? node.arguments[0]
        : ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
          ? node.moduleReference.expression
          : ts.isImportEqualsDeclaration(node)
            ? node.moduleReference
            : undefined;
    if (taken && (ts.isStringLiteral(taken) || ts.isNoSubstitutionTemplateLiteral(taken)))
      whole.add(taken.text);
    else if (taken) dynamic = true;
    // `require` named other than as a call's callee (`(require)(…)`, `const load = require`) may load anything.
    if (
      ts.isIdentifier(node) &&
      node.text === "require" &&
      !(ts.isCallExpression(node.parent) && node.parent.expression === node)
    )
      dynamic = true;
    if (ts.isIdentifier(node)) {
      const read = isBindingName(node) || !isReference(node) ? undefined : !inTarget && readAsMember(node);
      if (isBindingName(node)) bindings.set(node.text, (bindings.get(node.text) ?? 0) + 1);
      else if (read === false) touched.add(node.text);
      else if (read) {
        const paths = reads.get(node.text);
        if (paths) paths.push(read);
        else reads.set(node.text, [read]);
      }
    }
    // A type holds no code, but a class's `extends (…)` is code TypeScript also takes as a type.
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) continue;
    const target = (child: ts.Node) =>
      inTarget ||
      (ts.isBinaryExpression(node) &&
        node.left === child &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
      ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && node.initializer === child);
    ts.forEachChild(node, (child) => {
      stack.push([child, target(child)]);
    });
  }
  const found = { bindings, touched, reads, imports, whole, dynamic };
  facts.set(source, found);
  return found;
}
interface FileFacts {
  bindings: Map<string, number>;
  touched: Set<string>;
  /** Each owner's member paths read, for what they give: a nested object handed out may be changed. */
  reads: Map<string, string[][]>;
  imports: Map<string, { module: string; name: string }>;
  /** The modules imported whole (`* as fonts`, `require('./fonts')`). */
  whole: Set<string>;
  /** Whether it imports a module by a path worked out as it runs (`import(where)`), which may be any. */
  dynamic: boolean;
}
const facts = new WeakMap<ts.SourceFile, FileFacts>();

/** Whether an identifier is a name a declaration binds: a variable, a parameter, a function, a class, an import. */
function isBindingName(node: ts.Identifier): boolean {
  const parent = node.parent;
  return (
    ((ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isImportClause(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isNamespaceImport(parent) ||
      ts.isEnumDeclaration(parent)) &&
      parent.name === node) ||
    (ts.isShorthandPropertyAssignment(parent) && ts.isObjectBindingPattern(parent.parent))
  );
}

/** Whether an identifier refers to a name, rather than naming a member, a key, a label or an export. */
function isReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (
    (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) &&
    parent.name === node
  )
    return false;
  if (ts.isExportSpecifier(parent) || ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent))
    return false;
  if (ts.isJsxAttribute(parent) || ts.isPropertySignature(parent)) return false;
  return true;
}

/** The member path a reference is only read as (`fonts.bold` in a value: `bold`), or `false` when it's otherwise
 * used: changed, deleted, called, spread, or bare. Assignment targets are told apart as the file is walked. */
function readAsMember(node: ts.Identifier): string[] | false {
  let top: ts.Expression = node;
  for (;;) {
    const parent: ts.Node = top.parent;
    if (
      ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === top) ||
      typesOnly(parent)
    )
      top = parent;
    else break;
  }
  const path = memberNames(top);
  if (!path || path.length < 2) return false;
  const parent = top.parent;
  if (
    ts.isCallExpression(parent) ||
    ts.isNewExpression(parent) ||
    ts.isTaggedTemplateExpression(parent) ||
    ts.isSpreadElement(parent) ||
    ts.isSpreadAssignment(parent)
  )
    return false;
  if (
    ts.isDeleteExpression(parent) ||
    ts.isPrefixUnaryExpression(parent) ||
    ts.isPostfixUnaryExpression(parent)
  )
    return false;
  return path.slice(1);
}

/** Whether a node only types or groups what it holds, its value that one's: `(…)`, `…!`, `… as T`, `… satisfies T`,
 * `<T>…`. */
function typesOnly(
  node: ts.Node,
): node is
  | ts.ParenthesizedExpression
  | ts.NonNullExpression
  | ts.AsExpression
  | ts.SatisfiesExpression
  | ts.TypeAssertion {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node)
  );
}

/** How TypeScript parses a file, by its extension. */
const kindOf = (file: string) => SCRIPT_KINDS[path.extname(file).toLowerCase()] ?? ts.ScriptKind.TS;

/** A member's string in an object literal a file declares at its top level, by its names: `Lato` for
 * `['fonts', 'bold']` in `const fonts = { bold: 'Lato' }`, or `['default', 'bold']` in `export default { … }`. `unread`
 * when the file declares the owner but not as a literal Designlane reads to that string (`getFonts()`,
 * `flag ? { … } : {}`, a spread that may give the key); none when it doesn't declare the owner. */
export function memberString(
  file: string,
  code: string,
  members: string[],
  exported = false,
  /** Member paths read from the owner in the file importing it. */
  elsewhere: string[][] = NO_READS,
): Found<string> | "unread" | undefined {
  const kind = SCRIPT_KINDS[path.extname(file).toLowerCase()] ?? ts.ScriptKind.TS;
  const source = parsed(file, code, kind);
  if (!source) return "unread";
  const [owner = "", ...keys] = members;
  const top = topLevelOf(source);
  // Imported by name, it's the one exported as itself (`export const fonts = …`), not another under its name.
  if (exported && owner !== "default" && !top.exported.has(owner))
    return top.names.has(owner) ? "unread" : undefined;
  let node = top.names.get(owner);
  // `export default fonts`, the default being the top level's `fonts`.
  const local = node && node !== "unread" && ts.isIdentifier(node) ? node.text : owner;
  if (local !== owner) node = top.names.get(local) ?? "unread";
  if (node === undefined || node === "unread") return node;
  // Declared once and only read in its file: nothing there writes to it, hands it on or binds its name again, nor
  // reads out a nested object or array it holds (`const group = fonts.group`), which may be changed.
  if (local !== "default" && !onlyRead(source, local)) return "unread";
  if (escapes(node, factsOf(source).reads.get(local) ?? NO_READS, elsewhere)) return "unread";
  // An owner holding a function may change itself when called (`change() { this.regular = … }`).
  if (holdsFunction(node)) return "unread";
  for (const [i, key] of keys.entries()) {
    const value = ts.isObjectLiteralExpression(node) ? memberOf(node, key) : "unread";
    if (value === "unread") return "unread";
    node = unwrapped(value);
    if (i < keys.length - 1) continue;
    if (!ts.isStringLiteral(node) && !ts.isNoSubstitutionTemplateLiteral(node)) return "unread";
    const start = node.getStart(source) + 1;
    return { value: node.text, start, end: node.getEnd() - 1, kind: "literal" };
  }
  return "unread";
}

/** Whether any member path read from a literal, in its file or one importing it, gives a nested object or array it
 * holds, which may then be changed. Found once per literal and paths. */
function escapes(literal: ts.Expression, own: string[][], elsewhere: string[][]): boolean {
  return escapesBy(literal, own) || escapesBy(literal, elsewhere);
}

/** Whether any of one file's read paths gives a nested object or array of a literal, found once per literal and file. */
function escapesBy(literal: ts.Expression, reads: string[][]): boolean {
  const byReads = escapeCache.get(literal) ?? new WeakMap<string[][], boolean>();
  escapeCache.set(literal, byReads);
  const known = byReads.get(reads);
  if (known !== undefined) return known;
  const found = reads.some((read) => givesObject(literal, read));
  byReads.set(reads, found);
  return found;
}
const escapeCache = new WeakMap<ts.Expression, WeakMap<string[][], boolean>>();
/** No member paths read: one list, for the cache to know it. */
const NO_READS: string[][] = [];

/** Whether a literal holds a function anywhere in it: a method, a getter or setter, a function or an arrow. */
function holdsFunction(literal: ts.Expression): boolean {
  const known = functionCache.get(literal);
  if (known !== undefined) return known;
  let found = false;
  const stack: ts.Node[] = [literal];
  for (let node = stack.pop(); node && !found; node = stack.pop()) {
    if (ts.isFunctionLike(node)) found = true;
    else
      ts.forEachChild(node, (child) => {
        stack.push(child);
      });
  }
  functionCache.set(literal, found);
  return found;
}
const functionCache = new WeakMap<ts.Expression, boolean>();

/** Whether a member path read from a literal gives a nested object or array it holds. */
function givesObject(literal: ts.Expression, path: string[]): boolean {
  let node = literal;
  for (const key of path) {
    if (!ts.isObjectLiteralExpression(node)) return false;
    const value = memberOf(node, key);
    if (value === "unread") return false;
    node = unwrapped(value);
  }
  return ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node);
}

/** The member paths a file reads from a name it binds once: `['bold']` for `fonts.bold`. */
export function readsOf(file: string, code: string, name: string): string[][] {
  const source = parsed(file, code, kindOf(file));
  return source ? (factsOf(source).reads.get(name) ?? NO_READS) : NO_READS;
}

/** The value of an object literal's member of that key, when it's the one: written once, no spread or other member
 * beside it that may give the key (`...base`, `[key]: …`). Each object's members are found once. */
function memberOf(object: ts.ObjectLiteralExpression, key: string): ts.Expression | "unread" {
  let members = objectMembers.get(object);
  if (!members) {
    members = new Map();
    // When a spread or a computed key may give any key, none is surely the one written.
    const plain = object.properties.every((p) => ts.isPropertyAssignment(p) && keyName(p.name) !== undefined);
    for (const property of object.properties) {
      const name = ts.isPropertyAssignment(property) ? keyName(property.name) : undefined;
      if (name === undefined || !ts.isPropertyAssignment(property)) continue;
      members.set(name, !plain || members.has(name) ? "unread" : property.initializer);
    }
    objectMembers.set(object, members);
  }
  return members.get(key) ?? "unread";
}
const objectMembers = new WeakMap<ts.ObjectLiteralExpression, Map<string, ts.Expression | "unread">>();

/** A property's key as JavaScript reads it: `bold`, `'bold'`, `1.0` as `1`; none for a computed one, nor for
 * `__proto__`, which sets the prototype rather than a member. */
function keyName(name: ts.PropertyName): string | undefined {
  if ((ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === "__proto__") return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  if (ts.isNumericLiteral(name)) return String(Number(name.text));
  return undefined;
}

/** An expression without what only types it: `{ … } as const`, `({ … })`, `{ … } satisfies Theme`. */
function unwrapped(node: ts.Expression): ts.Expression {
  let at = node;
  while (typesOnly(at)) at = at.expression;
  return at;
}

/** What a file declares at its top level, each found once: the value of `const fonts = …` by name, and `default`'s
 * of `export default …`, `unread` for a name declared twice or written to anywhere after (`fonts.bold = …`,
 * `Object.assign(fonts, …)`); and the names it exports as themselves (`export const fonts`), not another's under
 * them (`export { actual as fonts }`). */
function topLevelOf(source: ts.SourceFile): TopLevel {
  const known = topLevels.get(source);
  if (known) return known;
  const names = new Map<string, ts.Expression | "unread">();
  const exported = new Set<string>();
  const exportedAgain = new Set<string>();
  const declare = (name: string, value: ts.Expression | undefined) =>
    names.set(name, names.has(name) || !value ? "unread" : unwrapped(value));
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      const exports = statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
      for (const d of statement.declarationList.declarations)
        if (ts.isIdentifier(d.name)) {
          declare(d.name.text, d.initializer);
          if (exports) exported.add(d.name.text);
        } else for (const name of bindingNames(d.name)) names.set(name, "unread");
    } else if (ts.isExportAssignment(statement)) declare("default", statement.expression);
    else if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    )
      for (const specifier of statement.exportClause.elements) {
        // `export { actual as fonts }` gives `fonts` another's value, and `actual` a second name it may be changed by.
        if (specifier.propertyName) {
          exported.delete(specifier.name.text);
          names.set(specifier.name.text, "unread");
        }
        exportedAgain.add((specifier.propertyName ?? specifier.name).text);
      }
    if (ts.isExportAssignment(statement)) {
      const value = unwrapped(statement.expression);
      if (ts.isIdentifier(value)) exportedAgain.add(value.text);
    }
  }
  // Exported under a second name, it may be changed by that one.
  for (const local of exportedAgain) if (exported.has(local)) names.set(local, "unread");
  const top = { names, exported };
  topLevels.set(source, top);
  return top;
}
/** A file's top-level declarations by name, and the names it exports as themselves. */
interface TopLevel {
  names: Map<string, ts.Expression | "unread">;
  exported: Set<string>;
}
const topLevels = new WeakMap<ts.SourceFile, TopLevel>();

/** Whether TypeScript found syntax errors parsing a file: its parser keeps them on the file, though not in its
 * declared type. */
function hasSyntaxErrors(source: ts.SourceFile): boolean {
  const { parseDiagnostics } = source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] };
  return (parseDiagnostics?.length ?? 0) > 0;
}

/** A file as TypeScript parses it, or none if it can't: syntax nested so deep it runs out of stack. */
function parsed(file: string, code: string, kind: ts.ScriptKind): ts.SourceFile | undefined {
  // Once per file and kind while a map is read.
  const byKind = sourceCache.get(code) ?? new Map<ts.ScriptKind, ts.SourceFile | undefined>();
  sourceCache.set(code, byKind);
  if (byKind.has(kind)) return byKind.get(kind);
  let source: ts.SourceFile | undefined;
  try {
    source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, kind);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  // A file it parses with errors (one the comment blanking damaged, `/[//]/`, or not TypeScript) isn't read as code.
  if (source && hasSyntaxErrors(source)) source = undefined;
  byKind.set(kind, source);
  return source;
}
const sourceCache = new Map<string, Map<ts.ScriptKind, ts.SourceFile | undefined>>();

/** Whether a node holds no values a map can name: a type, a regex or template literal, or JSX's text. */
const holdsNoValues = (node: ts.Node) =>
  ts.isTypeNode(node) ||
  ts.isInterfaceDeclaration(node) ||
  ts.isTypeAliasDeclaration(node) ||
  ts.isRegularExpressionLiteral(node) ||
  ts.isNoSubstitutionTemplateLiteral(node) ||
  ts.isTemplateExpression(node) ||
  ts.isJsxText(node) ||
  // A JSX attribute's string (`title="…"`), text however many lines it runs; not a string in code, which a value is.
  (ts.isJsxAttribute(node) && node.initializer !== undefined && ts.isStringLiteral(node.initializer));
/** How TypeScript parses a file, by its extension: a `.ts` file's `<T>(x: T) => x` isn't JSX. */
const SCRIPT_KINDS: Record<string, ts.ScriptKind> = {
  ".ts": ts.ScriptKind.TS,
  ".mts": ts.ScriptKind.TS,
  ".cts": ts.ScriptKind.TS,
  ".tsx": ts.ScriptKind.TSX,
  ".js": ts.ScriptKind.JS,
  ".mjs": ts.ScriptKind.JS,
  ".cjs": ts.ScriptKind.JS,
  ".jsx": ts.ScriptKind.JSX,
};

/** The name a value starting at `at` is given: by a key (`spacing: {`), or a declaration (`const spacing = [`). */
export function namedBefore(code: string, at: number): string | undefined {
  const owner = OWNER_BEFORE.exec(code.slice(Math.max(0, at - BEFORE_BRACE), at));
  return owner?.[2] ?? owner?.[3];
}

/** Whether the `switch` holding `offset` is a value: returned, assigned or given (`return switch`, `= switch`,
 * `(switch`), or the whole of a getter's body, nothing before or after it. */
function isSwitchValue(code: string, offset: number): boolean {
  const open = braceHolding(code, offset);
  if (open === undefined) return false;
  const head = /\bswitch\b[^{};]*$/.exec(code.slice(Math.max(0, open - BEFORE_BRACE), open));
  if (!head) return false;
  const before = code.slice(Math.max(0, open - BEFORE_BRACE), open - head[0].length).trimEnd();
  if (/(?:\breturn|[=(,])$/.test(before)) return true;
  // A getter's whole body: the brace before it opens a computed property, a `get`, or a function returning a value,
  // and the one after the switch closes it.
  const close = closingBrace(code, open);
  const opensBody = before.endsWith("{") && GETTER_BODY.test(before.slice(0, -1));
  return opensBody && close !== undefined && /^\s*\}/.test(code.slice(close + 1));
}

/** What opens a body whose value its last expression is: `var size: CGFloat`, `get`, `func size() -> CGFloat`. */
const GETTER_BODY = /(?:\b(?:var|let)\s+\w+\s*:\s*[^={};]+|(?:^|[{;\n])\s*get|\)\s*->\s*[^={};]+)\s*$/;

/** Whether the expression ending at `end` goes on past it: its next character, past spaces and blanked comments,
 * isn't one that ends it (`,`, `;`, a closing bracket, or the file's end), but a subscript, a member, a call or an
 * operator (`[1]`, `.slice(1)`, `?.[1]`, `&& { … }`). */
function goesOn(code: string, end: number): boolean {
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
const closingBrace = (code: string, open: number) => scopesOf(code).closes.get(open);

/** Whether what's written before `at`, past spaces and blanked comments on the lines above, lets an entry start
 * there: the file's start, or a `{`, `,`, `(` or `[` before it. */
function opensEntry(code: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && /\s/.test(code[i] ?? "")) i--;
  return i < 0 || "{,([".includes(code[i] ?? "");
}

/** A key or a name declared, ending where its value's brace opens: `const spacing = `, `{ spacing: `,
 * `, 'space-md': `, `const spacing: Record<string, number> = `; not a ternary's `? other :`, nor a name destructured
 * (`const { spacing = { … } } = supplied`), whose default stands only when what's destructured doesn't give it. */
const OWNER_BEFORE =
  /(?:[,{(]\s*(["']?)([\w$-]+)\1\s*:|\b(?:const|let|var)\s+([\w$]+)(?:\s*:[^=;{}]*)?\s*=)\s*$/;

/** Where the innermost brace holding `offset` opens. */
function braceHolding(code: string, offset: number): number | undefined {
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

/** Lets go of the files' scopes and line starts, once a map's been read. */
export function forgetScopes(): void {
  scopeCache.clear();
  typeSpanCache.clear();
  sourceCache.clear();
  bracketCache.clear();
  lineStarts.clear();
}

/** Whether `span` is an enum case's raw value, the whole of what follows its `=`: `0x73140D` in
 * `case red_800 = 0x73140D`. */
function isCaseRawValue(code: string, span: Span): boolean {
  // Back to its line's start, or the `;` before it on a line of several, but never further than a case is written.
  const window = code.slice(Math.max(0, span.start - MAX_CASE), span.start);
  const own = window.slice(Math.max(window.lastIndexOf("\n"), window.lastIndexOf(";")) + 1);
  return /\bcase\s+[A-Za-z_]\w*\s*=\s*$/.test(own);
}
/** The most a case's `case name =` is written in. */
const MAX_CASE = 200;

/** A CSS color written whole: a function (`rgb(51 102 230)`, `hsl(…)`) or a name (`white`, `rebeccapurple`). */
function cssColor(text: string): Color | undefined {
  if (!/^(?:(?:rgba?|hsla?)\(.*\)|[a-z]+)$/is.test(text)) return undefined;
  const hex = colorOf(text, true);
  return hex ? fromHex(hex) : undefined;
}

/** Whether `file` is an asset catalog's color, rather than JSON that names colors (`"primary": "#3366CC"`). */
export const isAssetCatalog = (file: string) => ASSET_CATALOG.test(file);
const ASSET_CATALOG = /\.(?:colorset|xcassets)\/|(?:^|\/)Contents\.json$/;

/** An asset catalog color at the line the map gives: the one `components` of the entry or object opening there. */
function assetColor(code: string, line: Span, appearance?: "light" | "dark"): Found<Color>[] {
  const open = code.indexOf("{", line.start);
  if (open === -1 || open >= line.end) return [];
  let componentsOpen = open;
  // The line opens the components, or an entry or color holding just one.
  if (!code.slice(line.start, open).includes('"components"')) {
    const object = valueAfter(code, open);
    if (!object) return [];
    const text = code.slice(object.start, object.end);
    const at = text.indexOf('"components"');
    if (at === -1 || text.indexOf('"components"', at + 1) !== -1) return [];
    componentsOpen = object.start + text.indexOf("{", at);
  }
  const components = valueAfter(code, componentsOpen);
  if (!components) return [];
  // The entry it's of says its appearance: one for dark says so (`"value" : "dark"`), and is no light color.
  const entry = enclosing(code, componentsOpen, (text) => text.includes('"idiom"'));
  if (!entry) return [];
  const dark = /"appearance"\s*:\s*"luminosity"\s*,\s*"value"\s*:\s*"dark"/.test(
    code.slice(entry.start, entry.end),
  );
  if (dark !== (appearance === "dark")) return [];
  const written = code.slice(components.start, components.end);
  return assetReadings({ text: written, kind: "components", language: "json", fileText: written }).map(
    (r) => ({
      value: r.value,
      ...components,
      kind: "components" as const,
    }),
  );
}

/** The object enclosing the one opening at `open` (three levels up at most) whose text `holds` says it's the one. */
function enclosing(code: string, open: number, holds: (text: string) => boolean): Span | undefined {
  let at = open;
  for (let level = 0; level < 3; level++) {
    let depth = 0;
    let i = at - 1;
    for (; i >= 0; i--) {
      const c = code[i];
      if (c === "}" || c === "]") depth++;
      else if (c === "{" || c === "[") {
        if (depth === 0) break;
        depth--;
      }
    }
    if (i < 0) return undefined;
    at = i;
    if (code[i] !== "{") continue;
    const object = valueAfter(code, i);
    if (object && holds(code.slice(object.start, object.end))) return object;
  }
  return undefined;
}

/** Where the bracket opening `text`'s first `(` closes, or -1. */
function closeOf(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") i = stringEnd(text, i) - 1;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

const byte = (hex: string, at: number) => Number.parseInt(hex.slice(at, at + 2), 16);

/** A color from `#rrggbb` or `#rrggbbaa`. */
export function fromHex(value: string): Color {
  const hex = value.slice(1);
  return {
    red: byte(hex, 0),
    green: byte(hex, 2),
    blue: byte(hex, 4),
    ...(hex.length === 8 && { alpha: byte(hex, 6) }),
  };
}

/** Whether `found` is `value`, given as `#rrggbb` or `#rrggbbaa`: the same channels and the same opacity, a color
 * written without one being opaque. */
export function holdsColor(found: Color, value: string): boolean {
  const hex = colorOf(value);
  if (!hex) return false;
  const wanted = fromHex(hex);
  return (
    found.red === wanted.red &&
    found.green === wanted.green &&
    found.blue === wanted.blue &&
    (found.alpha ?? 255) === (wanted.alpha ?? 255)
  );
}

/** A size as code writes one whole: `16`, `16.0`, `16f`, `16.dp`, `16dp`, `16pt`, `16px`, `17.sp`. */
const NUMBER = /^(\d+(?:\.\d+)?)(?:\.(?:dp|sp)|dp|sp|pt|px|[fF])?$/;

/** The number a value is, written whole, or the one its `label` is given inside it (`cornerRadius: 10` in
 * `FrameConfig(width: 20, cornerRadius: 10)`, `paddingVertical: 8` in `{ paddingVertical: 8 }`). */
export function numberValue(
  code: string,
  span: Span,
  label?: string,
  single = true,
): Found<number> | undefined {
  const value = code.slice(span.start, span.end);
  const whole = NUMBER.exec(value) ?? undefined;
  const sized = whole ? undefined : sizeArgument(code, span);
  if (sized) return numberValue(code, sized);
  if (whole) return { value: Number(whole[1]), ...span, kind: value === whole[1] ? "literal" : "expression" };
  const inner = label
    ? labelled(code, span, new RegExp(`(?<![\\w$.])${escaped(label)}\\s*[:=]\\s*`, "g"))
    : [];
  const only = single ? /^\{\s*[\w$]+\s*:\s*/.exec(value) : null;
  if (only) {
    const one = valueAfter(code, span.start + only[0].length);
    if (one && /^\s*,?\s*\}$/.test(code.slice(one.end, span.end))) inner.push(one);
  }
  for (const s of inner) {
    const n = NUMBER.exec(code.slice(s.start, s.end));
    if (n) return numberValue(code, s);
  }
  return undefined;
}

/** Calls whose one argument is a size: `RoundedCornerShape(12.dp)`, `RoundedCornerShape(size = 12.dp)`,
 * `RoundedRectangle(cornerRadius: 8)`, `PaddingValues(vertical = 24.dp)`. */
const SIZE_CALL =
  /^(?:RoundedCornerShape|RoundedRectangle|CornerSize|PaddingValues|BorderRadius\.circular|Radius\.circular)\(/;

/** The one argument of a size-holding call, without its label, when it's written whole there. */
function sizeArgument(code: string, span: Span): Span | undefined {
  const value = code.slice(span.start, span.end);
  const call = SIZE_CALL.exec(value);
  if (!call || closeOf(value) !== value.length - 1) return undefined;
  const argument = valueAfter(code, span.start + call[0].length);
  // One argument: it ends where the call does.
  if (!argument || argument.end !== trimmed(code, span.start, span.end - 1).end) return undefined;
  const label = /^[A-Za-z_]\w*\s*[:=]\s*/.exec(code.slice(argument.start, argument.end));
  return label ? { start: argument.start + label[0].length, end: argument.end } : argument;
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Each value given a label inside `span`, the label matched by `pattern` ending where its value starts. */
function labelled(code: string, span: Span, pattern: RegExp): Span[] {
  const matches = [...code.slice(span.start, span.end).matchAll(pattern)];
  const opens = openBrackets(
    code,
    matches.map((m) => span.start + (m.index ?? 0)),
    span.start,
  );
  const all = matches.flatMap((m, i) => {
    const value = valueAfter(code, span.start + (m.index ?? 0) + m[0].length);
    return value ? [{ ...value, open: opens[i] ?? [] }] : [];
  });
  // Its own, not a nested object's or call's: `{ nested: { fontSize: 12 }, fontSize: 24 }` gives 24. With none of
  // its own, the one a call it's built with gives, through calls only: `Wrapper(TextStyle(fontSize = 16.sp))`.
  const own = all.filter((s) => s.open.length <= 1);
  const [only] = all;
  const throughCalls = all.length === 1 && only?.open.every((at) => code[at] === "(");
  return (own.length > 0 ? own : throughCalls && only ? [only] : []).map(({ start, end }) => ({
    start,
    end,
  }));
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

/** A text style's size, family and weight, each the value its own label is given: `size:`, `fontSize`; `fontFamily`,
 * `.custom("…")`, `UIFont(name: "…")`; `weight:`, `fontWeight`, `.weight(…)`. A style that's
 * a number whole is its size (`static let title = 28.0`). */
export interface TextStyleValue {
  size?: Found<number>;
  /** The name the size is written as, when it's not a number there: `fontScale.finePrint`, `Dimens.large.sp`. */
  sizeName?: Found<string>;
  family?: Found<string>;
  weight?: Found<number>;
  /** A weight is given in a way Designlane doesn't read for an edit: `.bold()`, or the font's name (`Inter-Bold`). */
  weighted?: boolean;
  /** A size label is written, with a value Designlane doesn't read: `fontSize: 30 * MULTIPLIER`. */
  sized?: boolean;
  /** The definition writes only part of the style, and what it doesn't write may be given elsewhere: it's built on
   * another style (`...base`, `base.copy(…)`), it's a size alone (`case .title1: return 28`), or it calls the app's
   * own font helper (`.manRopeFont(size: 14)`). */
  partial?: boolean;
}

/** What a style is built on: a spread (`...fontFamilyScale.regular`), or a copy of another (`bodyMedium.copy(`,
 * `body.with(`). */
const BUILT_ON = /\.\.\.\s*[A-Za-z_$]|[\w$)]\.(?:copy|with|merge)\(/;
/** A Swift call to the app's own font helper, which may set what its arguments don't: `.manRopeFont(size: 14)`,
 * `StyleGuideFont.inter(size: 34)`, `StyleGuide.Font.inter(…)`, `fonts.inter(…)`; not the platform's
 * (`.system(size: 17)`, `.custom("Inter", size: 17)`), nor a platform style's modifiers (`Font.title.weight(.bold)`,
 * `.body.lowercaseSmallCaps()`). */
const FONT_HELPER =
  /^(?!(?:(?:SwiftUI\.)?Font)?\.(?:largeTitle|title|title2|title3|headline|subheadline|body|callout|footnote|caption|caption2)\b)(?:(?:[A-Za-z_]\w*)?\.)+(?!(?:system|custom|systemFont|boldSystemFont|italicSystemFont|monospacedSystemFont|monospacedDigitSystemFont|preferredFont|weight|bold|italic|width|leading|smallCaps|lowercaseSmallCaps|uppercaseSmallCaps|monospaced|monospacedDigit)\()[a-z]\w*\(/;

/** SwiftUI's weight modifiers, and a font name's weight: `Inter-Bold`, `Inter_18pt-SemiBold`. */
const WEIGHT_MODIFIER = /\.(?:bold|fontWeight)\(\s*\)|\.bold\(\s*\)/;
const NAMED_WEIGHT =
  /[-_](?:thin|hairline|ultra_?light|extra_?light|light|medium|semi_?bold|demi_?bold|bold|heavy|extra_?bold|black)(?:italic)?$/i;

const SIZE = /(?<![\w$.])(?:size|ofSize|fontSize|textSize)\s*[:=]\s*/g;
/** A size written as a name, with Compose's unit after it: `fontScale.finePrint`, `FONT_SIZES.XXXL`, `Dimens.large.sp`. */
const SIZE_NAME = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*?)(?:\.(?:sp|dp))?$/;
const FAMILY =
  /(?<![\w$.])(?:fontFamily|family)\s*[:=]\s*|(?:\.custom|\b(?:UI|NS)?Font)\(\s*(?:name\s*:\s*)?(?=["'])/g;
const WEIGHT = /(?<![\w$.])(?:fontWeight|weight)\s*[:=]\s*|\.(?:weight|fontWeight)\(\s*/g;

/** An Android style's text items: `<item name="android:textSize">24sp</item>`. */
const STYLE_ITEM =
  /<item\b[^>]*?\bname\s*=\s*(["'])(?<android>android:)?(?<item>textSize|fontFamily|typeface|textStyle|textFontWeight|fontVariationSettings)\1[^>]*>(?<value>[^<]*)(?<closed><\/item>)?/g;
/** Android's `textStyle` flags. */
const XML_TEXT_FLAGS = new Set(["normal", "bold", "italic"]);

/** An Android style's size, family and weight, each from its own item; with a parent, what it doesn't set may be
 * the parent's. */
function xmlStyleValue(code: string, span: Span): TextStyleValue {
  const out: TextStyleValue = {};
  let fontWeight: Found<number> | undefined;
  let weightUnread = false;
  let typeface: Found<string> | undefined;
  let familyUnread = false;
  let sizeUnread = false;
  for (const m of code.slice(span.start, span.end).matchAll(STYLE_ITEM)) {
    const item = m.groups?.item;
    // Only `fontFamily` is AppCompat's too; another unprefixed name is an app's own attribute.
    if (!m.groups?.android && item !== "fontFamily") continue;
    // An item its text doesn't give whole (`<![CDATA[serif]]>`): the part it sets isn't read, whatever else does.
    if (!m.groups?.closed) {
      if (item === "textSize") sizeUnread = true;
      else if (item === "textStyle" || item === "textFontWeight" || item === "fontVariationSettings")
        weightUnread = true;
      else familyUnread = true;
      continue;
    }
    const written = m.groups?.value ?? "";
    const value = written.trim();
    const start =
      span.start + (m.index ?? 0) + m[0].indexOf(">") + 1 + (written.length - written.trimStart().length);
    const at = { start, end: start + value.length };
    if (item === "textSize") {
      const size = numberValue(code, at);
      if (size) out.size = size;
      else if (value.startsWith("@dimen/")) out.sizeName = { value, ...at, kind: "identifier" };
      else out.sized = true;
    } else if (item === "fontFamily") {
      // AppCompat's `fontFamily` as well as the platform's `android:fontFamily`: two that differ leave it unread.
      if (out.family && out.family.value !== value) familyUnread = true;
      out.family = { value, ...at, kind: "literal" };
    }
    // A typeface other than the platform's (`serif`, `monospace`) is the family, unless `fontFamily` gives one.
    else if (item === "typeface")
      typeface = /^(?:normal|sans)$/.test(value) ? undefined : { value, ...at, kind: "literal" };
    else if (item === "textStyle") {
      // Flags in any order: `italic|bold` is bold; known flags without `bold` are regular.
      const flags = value.split("|").map((flag) => flag.trim());
      if (flags.every((flag) => XML_TEXT_FLAGS.has(flag)))
        out.weight = { value: flags.includes("bold") ? 700 : 400, ...at, kind: "literal" };
      else out.weighted = true;
    } else if (item === "fontVariationSettings") {
      // A variable font's axes (`'wght' 700`, or a resource giving them) may give the weight, which isn't read.
      weightUnread = true;
    } else if (item === "textFontWeight") {
      // A weight by its number (`700`) is the weight, over `textStyle`'s `bold`.
      const weight = /^\d+$/.test(value) ? Number(value) : undefined;
      if (weight !== undefined) fontWeight = { value: weight, ...at, kind: "literal" };
      else weightUnread = true;
    }
  }
  if (fontWeight) out.weight = fontWeight;
  if (typeface && !out.family) out.family = typeface;
  if (familyUnread) {
    delete out.family;
    out.partial = true;
  }
  if (sizeUnread) {
    delete out.size;
    delete out.sizeName;
    out.sized = true;
  }
  // A weight given in a way not read (`@integer/title_weight`) is the style's, whatever `textStyle` says.
  if (weightUnread) {
    delete out.weight;
    out.weighted = true;
  }
  if (!out.weight && out.family && NAMED_WEIGHT.test(out.family.value)) out.weighted = true;
  // A parent may give what the style doesn't: one named (`parent="Base"`), or, with none named, the one its name
  // is in (`Base.Child` in `Base`).
  const opening = code.slice(code.lastIndexOf("<style", span.start - 1), span.start);
  const parent = /\bparent\s*=\s*(["'])(.*?)\1/.exec(opening)?.[2];
  // A text appearance may give what the style doesn't set itself.
  const appearance = /\bname\s*=\s*["']android:textAppearance["']/.test(code.slice(span.start, span.end));
  const name = /\bname\s*=\s*(["'])(.+?)\1/.exec(opening)?.[2] ?? "";
  const inherits = parent === undefined ? name.includes(".") : parent !== "";
  if (inherits || appearance) out.partial = true;
  return out;
}

export function textStyleValue(file: string, code: string, span: Span): TextStyleValue {
  const language = languageOf(file);
  const whole = numberValue(code, span, undefined, false);
  // A size alone, its family and weight given elsewhere: `static let title = 28`, `<dimen name="title">22sp</dimen>`.
  if (whole) return { size: whole, partial: true };
  if (language === "xml") return xmlStyleValue(code, span);
  const out: TextStyleValue = {};
  const sizes = labelled(code, span, SIZE);
  for (const s of sizes) {
    const size = numberValue(code, s);
    if (size) {
      out.size = size;
      break;
    }
    const name = out.sizeName ? undefined : sizeName(code, s);
    if (name) out.sizeName = name;
  }
  const [family] = labelled(code, span, FAMILY);
  if (family) {
    const written = code.slice(family.start, family.end);
    const unquoted = /^(["'])(.*)\1$/s.exec(written)?.[2];
    out.family =
      unquoted === undefined
        ? { value: written, ...family, kind: "identifier" }
        : { value: unquoted, start: family.start + 1, end: family.end - 1, kind: "literal" };
  }
  const weights = labelled(code, span, WEIGHT);
  if (language)
    for (const w of weights) {
      const text = code.slice(w.start, w.end);
      const unquoted = /^(["'])(.*)\1$/s.exec(text);
      const at = unquoted ? { start: w.start + 1, end: w.end - 1 } : w;
      const [reading] = weightReadings({
        text: unquoted?.[2] ?? text,
        kind: unquoted ? "literal" : "expression",
        language,
        fileText: code,
      });
      if (reading) {
        out.weight = { value: reading.value, ...at, kind: unquoted ? "literal" : "expression" };
        break;
      }
    }
  if (!out.size && !out.sizeName && sizes.length > 0) out.sized = true;
  const value = code.slice(span.start, span.end);
  if (BUILT_ON.test(value) || (language === "swift" && FONT_HELPER.test(value))) out.partial = true;
  // A weight given but not read for an edit (`if (bold) FontWeight.Bold else …`, `.bold()`, `Inter-Bold`) is no
  // regular one.
  if (!out.weight)
    out.weighted =
      weights.length > 0 ||
      WEIGHT_MODIFIER.test(code.slice(span.start, span.end)) ||
      (out.family?.kind === "literal" && NAMED_WEIGHT.test(out.family.value));
  return out;
}

/** A size written as a name at `span`, its unit left out: `fontScale.finePrint`, `Dimens.large` in `Dimens.large.sp`. */
export function sizeName(code: string, span: Span): Found<string> | undefined {
  const name = SIZE_NAME.exec(code.slice(span.start, span.end))?.[1];
  return name
    ? { value: name, start: span.start, end: span.start + name.length, kind: "identifier" }
    : undefined;
}

/** The `index`th element of the array literal at `span` (`[0, 2, 4, 8]`), where it's written. */
export function arrayElement(code: string, span: Span, index: number): Span | undefined {
  if (code[span.start] !== "[" || code[span.end - 1] !== "]") return undefined;
  // Nor one the next line goes on from (`[0, 4]` then `[1]`): the value isn't the array.
  if (goesOn(code, span.end)) return undefined;
  const elements: Span[] = [];
  let depth = 0;
  let from = span.start + 1;
  for (let i = span.start + 1; i < span.end - 1; i++) {
    const c = code[i];
    // A `/` may open a regex, and a template may nest another, whose commas aren't the array's: which element is
    // which can't be told.
    if (c === "/" || c === "`") return undefined;
    if (c === '"' || c === "'") i = stringEnd(code, i) - 1;
    else if (c === "(" || c === "[" || c === "{") depth++;
    // The array's own bracket closing before the value's end (`[0, 4][1]`): the value isn't the array.
    else if ((c === ")" || c === "]" || c === "}") && --depth < 0) return undefined;
    else if (c === "," && depth === 0) {
      elements.push(trimmed(code, from, i));
      from = i + 1;
    }
  }
  const last = trimmed(code, from, span.end - 1);
  if (last.end > last.start) elements.push(last);
  // A spread before it (`[...base, 4]`) moves it by however many the spread gives.
  const spread = elements.slice(0, index + 1).some((e) => code.startsWith("...", e.start));
  return spread ? undefined : elements[index];
}

export type { Language };
