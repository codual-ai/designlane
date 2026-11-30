/**
 * Checking a map's text styles, part by part. An entry gives a size or a family, and a weight if it likes; the style
 * is kept when the code bears out what it gives, and refused only when the code gives one of them another value, or
 * none where nothing could give it. A part the code leaves to something else (a style it's built on, the app's own
 * font helper) is left out, not taken from the map.
 *
 * For example, `title` with size 24 is confirmed at `title: { fontSize: 24 }`, its family left to the text around
 * it. The same entry with size 20 is left out as `other-value`.
 */

import type { z } from "zod";
import { languageOf } from "../../edit/notation.js";
import type { CodeSpan, TypeLocations, ValueLocation } from "../types.js";
import { definedOnce, familyThroughName, moduleOf } from "./check-across-files.js";
import {
  type Code,
  definitionAt,
  type Failure,
  locationOf,
  nameOf,
  type Read,
  spanOf,
} from "./check-places.js";
import { type Found, valueAfter } from "./code-text.js";
import type { Definition } from "./read-definitions.js";
import { numberValue } from "./read-numbers.js";
import { sizeName, type TextStyleValue, textStyleValue } from "./read-text-styles.js";
import type { AGENT_WEIGHTS, TextStyleSchema } from "./schema.js";

/** Where a Compose family's font is written: in its value (`FontFamily(Font(R.font.inter))`), or in the value of
 * the family it names, defined in the same file (`fontFamily = appFontFamily`). */
function fontOf(
  code: string,
  family: { value: string; start: number; end: number },
): { start: number; end: number } {
  if (!/^[A-Za-z_]\w*$/.test(family.value)) return family;
  const defined = new RegExp(`\\bval\\s+${family.value}\\s*(?::[^=\\n]+)?=\\s*`).exec(code);
  const value = defined && valueAfter(code, defined.index + defined[0].length);
  return value ?? family;
}

/** An Android module's default resources: not a qualified folder's (`values-night/`, `values-sw600dp/`), nor a build
 * variant's (`src/debug/res/`), which apply to that variant only. */
const DEFAULT_RESOURCES = /^(?!(?:.*\/)?src\/(?!main\/)[^/]+\/res\/)(?:.*\/)?res\/values\/[^/]+\.xml$/;

/** Whether a file of `file`'s module's default resources names a resource `name`, in any tag or layout. */
async function declaresHere(code: Code, file: string, name: string): Promise<boolean> {
  const module = moduleOf(file);
  const named = new RegExp(`\\bname\\s*=\\s*["']${name}["']`);
  for (const other of await code.files())
    if (
      moduleOf(other) === module &&
      DEFAULT_RESOURCES.test(other) &&
      named.test((await code.texts(other)) ?? "")
    )
      return true;
  return false;
}

/** A size declared where Designlane doesn't read its value: it's the one of its name, but no number. */
const UNREAD_SIZE: { unread: true } = Object.freeze({ unread: true });

/** A dimension given as another's name: `@dimen/actual` in `<dimen name="title">@dimen/actual</dimen>`. */
function dimensionName(code: string, definition: Definition): { name: Found<string> } | undefined {
  const value = code.slice(definition.start, definition.end).trim();
  if (!/^@dimen\/\w+$/.test(value)) return undefined;
  const start = code.indexOf(value, definition.start);
  return { name: { value, start, end: start + value.length, kind: "identifier" } };
}

/** Whether an Android resource's definition is a dimension: `<dimen name="…">`, `<item name="…" type="dimen">`. */
function isDimension(code: string, definition: Definition): boolean {
  const tag = code.slice(code.lastIndexOf("<", definition.start), definition.start);
  return /^<dimen\b/.test(tag) || /^<item\b[^>]*\btype\s*=\s*["']dimen["']/.test(tag);
}

/** An owner's member, the whole expression: `fonts.bold`, `theme.fonts['heading']`; not `fonts.bold + ' 2'`. */
const MEMBER_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[\s*(?:'[^'\n]+'|"[^"\n]+"|\d+)\s*\])+$/;

/** How many names a size is followed through: `fontScale.finePrint` to `variables.fontSizeExtraSmall` to `9`. */
const MAX_NAMES = 3;

/** The number a size written as a name (`fontScale.finePrint`) is given where the name is defined, following a name
 * given another (`finePrint: variables.fontSizeExtraSmall`), and where the number is, reached through the names. */
async function sizeThroughName(
  code: Code,
  file: string,
  text: string,
  name: Found<string>,
  via: CodeSpan[] = [],
  // The style's own file: an Android dimension's aliases are each looked for from its module first.
  origin = file,
): Promise<{ value: number; location: ValueLocation } | Failure> {
  const through = [...via, spanOf(file, text, name)];
  // An Android dimension is the resource of its name in the default resources: `@dimen/text_size_large`.
  const dimen = /^@dimen\/(\w+)$/.exec(name.value)?.[1];
  const defined = await definedOnce(
    code,
    dimen ? origin : file,
    dimen ?? name.value,
    // An Android dimension is only a `<dimen>`, not an `<integer>` or a `<string>` of its name; one whose value isn't
    // read still is the one, so another module's isn't taken for it.
    (c, d) => {
      if (!dimen) return sizeWritten(c, d, nameOf(name.value));
      if (!isDimension(c, d)) return undefined;
      return sizeWritten(c, d, nameOf(name.value)) ?? dimensionName(c, d) ?? UNREAD_SIZE;
    },
    dimen ? (other) => DEFAULT_RESOURCES.test(other) : undefined,
  );
  // Another module's dimension stands for one only when the style's own module declares none of its name, however
  // it's written: one it declares but Designlane doesn't read is still its own.
  if (
    dimen &&
    defined &&
    moduleOf(defined.file) !== moduleOf(origin) &&
    (await declaresHere(code, origin, dimen))
  )
    return {
      kind: "unread-name",
      why: `${name.value} is declared in its own module in a way Designlane doesn't read`,
      at: "",
    };
  const size = defined?.value;
  if (defined && size && "name" in size && through.length < MAX_NAMES)
    return sizeThroughName(code, defined.file, defined.code, size.name, through, origin);
  if (!defined || !size || "unread" in size || !("number" in size))
    return { kind: "unread-name", why: `${name.value} isn't defined once in the app as a number`, at: "" };
  const { number } = size;
  return {
    value: number.value,
    location: { ...locationOf(defined.file, defined.code, number), via: through },
  };
}

/** A size where a name is defined: a number, or another name. */
function sizeWritten(
  code: string,
  definition: Definition,
  label: string,
): { number: Found<number> } | { name: Found<string> } | undefined {
  const number = numberValue(code, definition, label);
  if (number) return { number };
  const name = sizeName(code, definition);
  return name && { name };
}

/** Whether a font resource's name (`roboto_regular_mono`) is of `family` (`roboto mono`): its words, in order,
 * starting with the first. */
function namesFont(resource: string, family: string): boolean {
  const words = family
    .toLowerCase()
    .split(/[\s_-]+/)
    .filter(Boolean);
  const parts = resource.toLowerCase().split("_");
  if (words[0] !== parts[0]) return false;
  let at = 0;
  for (const part of parts) if (part === words[at]) at++;
  return at === words.length;
}

/** How an agent names the platform's font. */
export const PLATFORM_FONT = /^(?:system|default)$/i;

/** The weights an agent names, by the hundreds the code gives them. */
const WEIGHT_VALUES: Record<(typeof AGENT_WEIGHTS)[number], number> = {
  thin: 100,
  ultraLight: 200,
  light: 300,
  regular: 400,
  medium: 500,
  semibold: 600,
  bold: 700,
  heavy: 800,
  black: 900,
};

/** A text style the map gives, checked part by part where it says it's written. A part the code there gives
 * another value for refuses the style; one Designlane can't read there (a family from a spread, a size worked out
 * as the app runs) is left out of the style, not taken from the map. The style is kept when the code bears out at
 * least one of its parts. */
export async function textStyleAt(
  code: Code,
  reference: string,
  style: z.infer<typeof TextStyleSchema>,
): Promise<Read<{ locations: TypeLocations; unread: StylePart[] }>> {
  if (style.size === undefined && !style.family)
    return { kind: "no-size-or-family", why: "it gives neither a size nor a family", at: style.at };
  const at = await definitionAt(code.texts, reference, style.at);
  if ("why" in at) return at;
  const written = textStyleValue(at.file, at.code, at.definition);
  const parts: [StylePart, Part][] = [];
  if (style.size !== undefined) parts.push(["size", await sizePart(code, at, written, style.size)]);
  if (style.family) parts.push(["family", await familyPart(code, at, written, style.family)]);
  if (style.weight) parts.push(["weight", weightPart(at, written, style.weight)]);
  const failures = parts.flatMap(([, part]) => (isFailure(part) ? [part] : []));
  const wrong = failures.find((part) => !part.unread);
  if (wrong) return failureAt(wrong, style.at);
  const locations: TypeLocations = Object.assign(
    {},
    ...parts.map(([, part]) => (isFailure(part) ? {} : part)),
  );
  // Kept when the code bears out a part: one it writes there, or one it reads there but no edit writes.
  const borneOut = Object.keys(locations).length > 0 || parts.some(([, part]) => part === READ_WITHOUT_PLACE);
  const [first] = failures;
  if (!borneOut && first) return failureAt(first, style.at);
  return { locations, unread: parts.flatMap(([name, part]) => (isFailure(part) ? [name] : [])) };
}

/** A text style's parts a map gives, each checked on its own. */
export type StylePart = "size" | "family" | "weight";

/** A part of a text style not borne out: `unread` when the code gives it in a way Designlane can't read there,
 * rather than not at all (a part not written is the platform's default, which the map's other value isn't). */
type Unread = Failure & { unread?: boolean };
/** One part of a text style: where the code there writes it, or why it isn't read there. */
type Part = TypeLocations | Unread;
const isFailure = (part: Part): part is Unread => "why" in part;
/** A part the code writes there, read but with no place an edit writes: Android's `textStyle` flags. */
const READ_WITHOUT_PLACE: TypeLocations = Object.freeze({});
const failureAt = ({ kind, why }: Unread, at: string): Failure => ({ kind, why, at });
type StyleAt = { file: string; line: number; code: string };

async function sizePart(code: Code, at: StyleAt, written: TextStyleValue, wanted: number): Promise<Part> {
  // A size written as a name (`fontSize: fontScale.finePrint`) is the number that name is defined as.
  const size = written.size
    ? { value: written.size.value, location: locationOf(at.file, at.code, written.size) }
    : written.sizeName && (await sizeThroughName(code, at.file, at.code, written.sizeName));
  if (!size)
    return {
      kind: "no-size",
      why: "no size is written there",
      at: "",
      unread: !!(written.sized || written.partial),
    };
  if ("why" in size) return { ...size, unread: true };
  if (size.value !== wanted)
    return {
      kind: "other-value",
      why: written.sizeName
        ? `${written.sizeName.value} is ${size.value}, not ${wanted}`
        : `its size there is ${size.value}, not ${wanted}`,
      at: "",
    };
  return { fontSize: size.location };
}

async function familyPart(code: Code, at: StyleAt, written: TextStyleValue, wanted: string): Promise<Part> {
  const family = written.family;
  if (PLATFORM_FONT.test(wanted)) {
    // The platform's font is one no name is written for (`.system(size: 17)`): one that is, isn't it.
    // Compose names the platform's font too: `FontFamily.Default`, `FontFamily.SansSerif`.
    if (family && !/^FontFamily\.(?:Default|SansSerif)$/.test(family.value))
      return { kind: "other-value", why: `its family there is ${family.value}, not the platform's`, at: "" };
    // None written is the platform's, unless what the definition doesn't write may be given elsewhere.
    if (!family && written.partial)
      return { kind: "no-family", why: "its family may be given elsewhere", at: "", unread: true };
    return {};
  }
  // Not written is no family but the platform's, unless it may be given elsewhere.
  const notWritten = (unread: boolean): Unread => ({
    kind: "no-family",
    why: `the family ${wanted} isn't written there`,
    at: "",
    unread,
  });
  if (!family) return notWritten(!!written.partial);
  const name = wanted.toLowerCase();
  if (family.kind === "literal") {
    // A font's file name names its family and weight: `Inter-SemiBold`.
    const value = family.value.toLowerCase();
    const kind = value === name ? "literal" : value.startsWith(`${name}-`) ? "family-name" : undefined;
    if (!kind)
      return { kind: "other-value", why: `its family there is ${family.value}, not ${wanted}`, at: "" };
    return { fontFamily: locationOf(at.file, at.code, { ...family, kind }) };
  }
  // A JavaScript family written as an owner's name (`fontFamily: fonts.bold`) is the string that name is defined as,
  // that family whole: a font's file name (`Lato-Bold`) gives a weight too, which isn't checked through a name.
  if (languageOf(at.file) === "js") {
    const named = MEMBER_NAME.test(family.value) ? await familyThroughName(code, at.file, family) : undefined;
    if (!named || "unread" in named.value) return notWritten(true);
    const value = named.value.value;
    if (value.toLowerCase().startsWith(`${name}-`)) return notWritten(true);
    if (value.toLowerCase() !== name)
      return { kind: "other-value", why: `${family.value} is ${value} there, not ${wanted}`, at: "" };
    const location = locationOf(named.file, named.code, { ...named.value, kind: "literal" });
    return { fontFamily: { ...location, via: [spanOf(at.file, at.code, family)] } };
  }
  // Compose's font is a resource the family names: `FontFamily(Font(R.font.inter_variable))` for Inter.
  const font = fontOf(at.code, family);
  const resource = /\bR\.font\.(\w+)/.exec(at.code.slice(font.start, font.end));
  // A family named, but not for a font resource Designlane reads (`fontFamily = brandFamily()`).
  if (!resource) return notWritten(true);
  if (!namesFont(resource[1] ?? "", name))
    return { kind: "other-value", why: `its font there is R.font.${resource[1]}, not ${wanted}`, at: "" };
  const start = font.start + resource.index + resource[0].length - (resource[1] ?? "").length;
  return {
    fontFamily: locationOf(at.file, at.code, {
      start,
      end: start + (resource[1] ?? "").length,
      kind: "family-name",
    }),
  };
}

function weightPart(at: StyleAt, written: TextStyleValue, wanted: (typeof AGENT_WEIGHTS)[number]): Part {
  const value = WEIGHT_VALUES[wanted];
  if (written.weight) {
    if (written.weight.value !== value)
      return {
        kind: "other-value",
        why: `its weight there is ${written.weight.value}, not ${wanted}`,
        at: "",
      };
    // Android's `textStyle` flags (`bold|italic`) are read, but an edit doesn't write them, so they have no place.
    if (languageOf(at.file) === "xml") return READ_WITHOUT_PLACE;
    return { fontWeight: locationOf(at.file, at.code, written.weight) };
  }
  // Text given no weight is regular, so a regular style's weight needn't be written, and has no place. One given a
  // weight Designlane doesn't read (`.bold()`, `Inter-Bold`) isn't regular, but may be the map's other weight.
  if (wanted === "regular") {
    if (written.weighted)
      return { kind: "no-weight", why: "a weight is written there, so it isn't regular", at: "" };
    // None written is regular, unless what the definition doesn't write may be given elsewhere.
    if (written.partial)
      return { kind: "no-weight", why: "its weight may be given elsewhere", at: "", unread: true };
    return {};
  }
  return {
    kind: "no-weight",
    why: `the weight ${wanted} isn't written there`,
    at: "",
    unread: !!(written.weighted || written.partial),
  };
}
