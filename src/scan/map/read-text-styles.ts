/**
 * A text style's size, family and weight, as a definition's value writes them, and whether it writes only part of
 * the style: one built on another style, or made with the app's own font helper, leaves the rest to them.
 *
 * For example, `TextStyle(fontSize = 24.sp, fontWeight = FontWeight.Bold)` gives a size of 24 and a bold weight.
 * `...base, fontSize: 14` gives a size only: its family and weight come from `base`.
 */

import { languageOf } from "../../edit/notation.js";
import { weightReadings } from "../../edit/type-values.js";
import type { Found, Span } from "./code-text.js";
import { labelled, numberValue } from "./read-numbers.js";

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
