/**
 * What a line of code defines, and the value each definition is given, with where it's written: what an agent's map
 * entry is checked against. A map's entry is confirmed only by the value its definition is given, read whole, never by
 * something written nearby: a comment, a neighbor's value, an argument of an unrelated call, a number in a sum.
 *
 * For example, `md: 16`, `surface = Color(hex: 0x121212)`, `<color name="accent">#3366CC</color>` and Swift's
 * `case .title1: return 28` each define a name with a value. `"x = Color.white;"` defines nothing: it's in a string.
 */

import { callArguments, type Language } from "../../edit/notation.js";
import {
  BEFORE_BRACE,
  blockValue,
  braceHolding,
  closingBrace,
  goesOn,
  lineAt,
  opensEntry,
  type Span,
  trimmed,
  valueAfter,
  withoutStrings,
} from "./code-text.js";
/** The font-size key a Tailwind class names (base for text-base). */
export function tailwindFontSizeKey(name: string): string | undefined {
  return name.startsWith("text-") && name.length > 5 ? name.slice(5) : undefined;
}

/** A name a line defines, and where the value it's given is written. */
export interface Definition extends Span {
  name: string;
  /** Set for one appearance's color of a light and a dark given together, so the other isn't taken to be it too. */
  ofPair?: boolean;
  /** Set where the call it's an argument of says its number is hex: `byRGBHex(light: 0x2267F5)`. */
  hex?: boolean;
}

/** A name given a value with `=`: `let surface: Color =`, `val Purple40 =`, `primary =` as an argument, `const X =`. */
const ASSIGNED = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?::\s*[\w.<>?[\] ]{1,60}?\s*)?=(?![=>])/g;
/** A computed property: `var tint: Color {`. */
const COMPUTED = /\b(?:var|val)\s+([A-Za-z_$][\w$]*)\s*:\s*[\w.<>?]+\s*\{/g;
/** A call that makes a color: one named for it (`DynamicColor`, `UIColor.byRGBHex`), or `.init` where a color is
 * expected. */
export const COLOR_CALLEE = /color|^\.init$/i;
/** A call's name, up to its parenthesis: `DynamicColor`, `UIColor.byRGBHex`. */
export const CALLEE_NAME = /^\.?[A-Za-z_][\w.]*(?=\()/;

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
export function definitionOnLine(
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
    const named = own.filter(
      (d) => d.name === name || d.name.replace(/^--/, "") === name || d.name === tailwindFontSizeKey(name),
    );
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
export const OPACITY_LABEL = /alpha|opacity/i;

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
/** An object's key, ending where its value's brace opens: `gray: `, `'blue-gray': `; not a ternary's `? gray :`. */
const KEY_BEFORE = /[,{]\s*(["']?)([\w$-]+)\1\s*:\s*$/;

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

/** A key or a name declared, ending where its value's brace opens: `const spacing = `, `{ spacing: `,
 * `, 'space-md': `, `const spacing: Record<string, number> = `; not a ternary's `? other :`, nor a name destructured
 * (`const { spacing = { … } } = supplied`), whose default stands only when what's destructured doesn't give it. */
const OWNER_BEFORE =
  /(?:[,{(]\s*(["']?)([\w$-]+)\1\s*:|\b(?:const|let|var)\s+([\w$]+)(?:\s*:[^=;{}]*)?\s*=)\s*$/;
