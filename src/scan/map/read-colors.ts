/**
 * The color a definition's value is, written whole: a literal, a light and a dark one given together, an asset
 * catalog's color, or another color's name with any opacity after it. Colors are read with the readers a code edit
 * uses, so a confirmed color is one an edit can change.
 *
 * For example, `Color(0xFF3366CC)`, `UIColor(resource: .blue500Light)` and `Blue50.copy(alpha = .5f)` are colors.
 * `Color(.red)` alone isn't read as an asset's: it may be the platform's adapting red.
 */

import { assetReadings, callChannelReadings } from "../../edit/color-channels.js";
import { hexReadings } from "../../edit/color-hex.js";
import { type Color, showColor } from "../../edit/color-value.js";
import { callArguments, type Language, languageOf } from "../../edit/notation.js";
import { colorOf } from "../../frameworks/css-color.js";
import { type OpacityCall, opacityCallsAt, withOpacityRounded } from "../../frameworks/swiftui-colors.js";
import type { ValueKind } from "../types.js";
import {
  BEFORE_BRACE,
  braceHolding,
  closeOf,
  type Found,
  type Span,
  trimmed,
  valueAfter,
} from "./code-text.js";
import { CALLEE_NAME, COLOR_CALLEE, OPACITY_LABEL } from "./read-definitions.js";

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

/** A hex number's readings as a color, where the code says it's one. */
function hexNumberColors(language: Language, code: string, span: Span): Found<Color>[] {
  const text = code.slice(span.start, span.end);
  return hexReadings({ text, kind: "literal", language, fileText: text }).map((r) => ({
    value: r.value,
    ...span,
    kind: "literal" as const,
  }));
}

/** A color found, with each way it may be written when it's worked out with opacity that isn't a whole byte. */
export type FoundColor = Found<Color> & { writtenAs?: string[] };

/** What a color definition's value is: a color written in place (each of its readings, for eight hex digits whose
 * opacity may be first or last), a light and a dark one, or another color's name, in Swift with opacity calls
 * after it (`Palette.grey.withAlphaComponent(0.6)`). */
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
/** A Swift enum with string raw values, ending where its brace opens: `enum ColorStudio: String`. */
const STRING_ENUM = /\benum\s+(\w+)\s*:\s*(?:Swift\.)?String\b[^{};"']*$/;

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
