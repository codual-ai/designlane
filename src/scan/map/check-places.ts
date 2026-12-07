/**
 * Finding what a map entry's place defines: the file and line the map gives, and the definition there of the entry's
 * name, as the code writes it (`Theme.surface`, `spacing.md`, `R.style.Title`, `gray-50` in a Tailwind config).
 *
 * For example, the entry `Primary` at `Color.kt:6` is checked against `val Primary = Color(0xFF6750A4)` on line 6.
 * The entry `Secondary` at the same place is left out as `no-definition`: nothing of that name is defined there.
 */

import { type Language, languageOf } from "../../edit/notation.js";
import type { CodeSpan, ValueLocation } from "../types.js";
import { lineAt, lineStartsOf } from "./code-text.js";
import { isAssetCatalog } from "./read-colors.js";
import {
  type Definition,
  definitionOnLine,
  keyHolding,
  namedBefore,
  ownerHolding,
  tailwindFontSizeKey,
} from "./read-definitions.js";
import { outsideValues } from "./read-js-source.js";
import { arrayElement } from "./read-numbers.js";
import { placeOf, type UnconfirmedKind } from "./schema.js";

/** What a map's entries are checked against: each file's text, read once, from inside the app's folder only. */
export type Texts = (file: string) => Promise<string | undefined>;

/** The app's code: each file's text, and its files, listed once, for a name defined in a file other than where it's
 * written. */
export interface Code {
  texts: Texts;
  /** Each file's text as written, its comments kept: what TypeScript's parser reads. */
  originals: Texts;
  files: () => Promise<string[]>;
}

/** The last name in a reference: `surface` in `Theme.surface`, `md` in `spacing.md`. */
export const nameOf = (reference: string) => namesOf(reference).at(-1) ?? reference;

/** A reference's names, a bracket's string or number as one: `textSizes['10pt']` is `textSizes`, `10pt`;
 * `space[1]` is `space`, `1`. */
export const namesOf = (reference: string) =>
  [
    ...reference.matchAll(
      /\[\s*["']([^"']+)["']\s*\]|\[\s*(\d+(?:\.\d+)?)\s*\]|[A-Za-z_$][\w$-]*|\d+(?:\.\d+)?/g,
    ),
  ].map((m) => m[1] ?? m[2] ?? m[0]);

/** A font size written as a pair read as its first item, the size. */
function firstFontSizeItem(code: string, reference: string, definition: Definition): Definition {
  if (tailwindFontSizeKey(nameOf(reference)) === undefined) return definition;
  const first = arrayElement(code, definition, 0);
  return first ? { ...definition, ...first } : definition;
}

/** Whether a name may be a nested key's path joined with dashes: `gray-50`, not `-x` or `--brand`. */
const isDashedPath = (name: string) => /^[A-Za-z_$][\w$]*(?:-[\w$]+)+$/.test(name);

/** The definition at the map's line of a last name that's a nested key's path joined with dashes, the way Tailwind
 * names its colors: `gray-50` is the `50` held by `gray: { … }`, its dark one's by `grayDark: { … }`. None when the line has no such key, or the key isn't
 * that one's. */
function dashedKey(
  file: string,
  code: string,
  line: number,
  language: Language,
  reference: string,
  appearance?: "light" | "dark",
): Definition | undefined {
  const name = nameOf(reference);
  const dash = name.lastIndexOf("-");
  const [parent, key] = [name.slice(0, dash), name.slice(dash + 1)];
  const own = definitionOnLine(code, line, language, [key], appearance);
  // Not a type's (`type Colors = { gray: { 50: … } }`), which is no value.
  const typed = language === "js" && own !== undefined && outsideValues(file, code, own.start);
  const holder = own?.name === key && !typed ? keyHolding(code, own.start) : undefined;
  // The dark one may be under the name's own dark: `grayDark: { 100: … }` for `gray-100`.
  const holds = holder === parent || (appearance === "dark" && holder === `${parent}Dark`);
  return holds ? own : undefined;
}

/** The line the Android style holding the line `span` opens on, when `span` is one of its items' and not its own
 * opening: the last `<style` before it, not closed, nor closing itself (`<style name="Empty"/>`). */
function styleOpening(code: string, span: { start: number; end: number }): number | undefined {
  if (/<style\b/.test(code.slice(span.start, span.end))) return undefined;
  // The last style tag before the line, from the file's tags found once: an opening one, not closing itself.
  const tags = styleTagsOf(code);
  let [low, high] = [0, tags.length - 1];
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((tags[middle]?.at ?? 0) < span.start) low = middle + 1;
    else high = middle - 1;
  }
  const tag = tags[high];
  return tag?.opens ? lineOf(code, tag.at) : undefined;
}

/** A file's Android style tags in order: where each is, and whether it opens a style with items (not `</style>`
 * nor `<style … />`). */
function styleTagsOf(code: string): { at: number; opens: boolean }[] {
  const known = styleTags.get(code);
  if (known) return known;
  const tags = [...code.matchAll(/<\/style\s*>|<style\b[^<>]*>/g)].map((m) => ({
    at: m.index,
    opens: !m[0].startsWith("</") && !m[0].endsWith("/>"),
  }));
  styleTags.set(code, tags);
  return tags;
}
const styleTags = new Map<string, { at: number; opens: boolean }[]>();

/** How a map refers to an Android style: `@style/H1`, `R.style.H1_AppBar`. */
const ANDROID_STYLE_REFERENCE = /^(?:@style\/|R\.style\.)/;

/** An Android style's resource name, as the map refers to it: `@style/H1.AppBar`, or `R.style.H1_AppBar` for the
 * style declared on the map's line. */
function androidStyleName(reference: string, line: string): string | undefined {
  const linked = /^@style\/([\w.]+)$/.exec(reference)?.[1];
  if (linked) return linked;
  // `R.style.X` is the style's name with its dots as underscores, which can't be undone: `Widget_Title` may be
  // either. The style declared on the line is the one it generates.
  const generated = /^R\.style\.(\w+)$/.exec(reference)?.[1];
  const declared = /<style\b[^>]*\bname\s*=\s*(["'])(.+?)\1/.exec(line)?.[2];
  return generated && declared?.replace(/\./g, "_") === generated ? declared : undefined;
}

export type Failure = { kind: UnconfirmedKind; why: string; at: string };
export type Read<T> = T | Failure;

/** The definition the map's entry is at, its file's text with comments blanked, or why there's none. */
export async function definitionAt(
  texts: Texts,
  reference: string,
  at: string,
  appearance?: "light" | "dark",
): Promise<Read<{ file: string; line: number; code: string; definition: Definition }>> {
  const { file, line: mapped } = placeOf(at);
  const text = await texts(file);
  if (text === undefined) return { kind: "outside-app", why: "the file isn't in the app's folder", at };
  const language = languageOf(file);
  if (!language) return { kind: "unread-file", why: "Designlane doesn't read this kind of file", at };
  const code = text;
  const given = lineAt(code, mapped);
  if (!given) return { kind: "no-line", why: `the file has no line ${mapped}`, at };
  // An asset catalog's color is the entry opening at the line, not a name.
  if (isAssetCatalog(file))
    return { file, line: mapped, code, definition: { name: nameOf(reference), ...given } };
  // An Android style is its whole resource name: `@style/H1.AppBar`, `R.style.H1_AppBar`; one the map gives at one of
  // its items' lines is the style opening above them.
  const isStyle = language === "xml" && ANDROID_STYLE_REFERENCE.test(reference);
  const line = (isStyle && styleOpening(code, given)) || mapped;
  const span = lineAt(code, line) ?? given;
  const style = isStyle ? androidStyleName(reference, code.slice(span.start, span.end)) : undefined;
  const names = isStyle ? [style ?? ""] : namesOf(reference).slice(-2).reverse();
  const onLine = definitionOnLine(code, line, language, names, appearance);
  // In an object, a dashed name that isn't on the line whole is only its path's key: not any `50` for `blue-50`.
  const whole =
    onLine?.name.replace(/^--/, "") === names[0] || onLine?.name === tailwindFontSizeKey(names[0] ?? "");
  const isPath = (language === "js" || language === "json") && isDashedPath(nameOf(reference));
  const dashed =
    isStyle || whole || !isPath ? undefined : dashedKey(file, code, line, language, reference, appearance);
  const found = isStyle || whole || !isPath ? onLine : dashed;
  // A style is only the one of its exact name: not `TitleLarge` for `Title`.
  const definition = isStyle && found?.name !== style ? undefined : found;
  // JSON is only data, so its key is the name: no `primaryDisabled` for `colors.primary`.
  const named =
    language !== "json" ||
    dashed !== undefined ||
    names.includes(definition?.name ?? "") ||
    definition?.name === tailwindFontSizeKey(names[0] ?? "");
  if (!definition || !named || !keyOfOwner(file, code, language, reference, definition))
    return { kind: "no-definition", why: `no ${nameOf(reference)} is defined there`, at };
  return { file, line, code, definition: firstFontSizeItem(code, reference, definition) };
}

/** Whether a JavaScript or JSON key the reference gives in brackets (`spacing[1]`, `textSizes['10pt']`) is one of
 * the object it names, not of an object inside another (`space = [0, { 1: 4 }]`). Any other reference is. */
function keyOfOwner(
  file: string,
  code: string,
  language: Language,
  reference: string,
  definition: Definition,
): boolean {
  const bracket = bracketKey(reference);
  if (!bracket || (language !== "js" && language !== "json")) return true;
  // A type's (`type Theme = { spacing: [0, 4] }`) or a regex's is no value.
  if (language === "js" && outsideValues(file, code, definition.start)) return false;
  // The array an element is in (`space` for `space[1]`, a whole number's index), or the key itself, exactly: not `10:`
  // for `[1]`.
  if (definition.name === bracket.owner)
    return (
      bracket.index !== undefined &&
      code[definition.start] === "[" &&
      namedBefore(code, definition.start) === bracket.owner
    );
  return definition.name === bracket.key && ownerHolding(code, definition.start) === bracket.owner;
}

/** The key a reference gives in its last brackets, and the name of what it's a key of: `1` of `spacing` in
 * `theme.spacing[1]`, `10pt` of `textSizes` in `textSizes['10pt']`; with `index` when it's a whole number unquoted,
 * an array's element as well as a key. */
export function bracketKey(reference: string): { key: string; owner: string; index?: number } | undefined {
  const bracket = /\[\s*(?:(["'])([^"'\]]+)\1|(\d+(?:\.\d+)?))\s*\]$/.exec(reference);
  if (!bracket) return undefined;
  // An unquoted number is the number's key, as JavaScript reads it: `[1.0]` is `1`.
  const key = bracket[2] ?? (bracket[3] === undefined ? "" : String(Number(bracket[3])));
  const owner = nameOf(reference.slice(0, bracket.index));
  return { key, owner, ...(bracket[3] && /^\d+$/.test(bracket[3]) && { index: Number(bracket[3]) }) };
}

/** Where a value is written: its line is the one its text starts on, which may be below the map's. */
export const locationOf = (
  file: string,
  code: string,
  found: { start: number; end: number; kind: ValueLocation["kind"] },
): ValueLocation => ({
  file,
  line: lineOf(code, found.start),
  start: found.start,
  end: found.end,
  kind: found.kind,
});
/** The line `at` is on, from the file's line starts. */
export function lineOf(code: string, at: number): number {
  const starts = lineStartsOf(code);
  // The last line starting at or before `at`.
  let [low, high] = [0, starts.length - 1];
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((starts[middle] ?? 0) <= at) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}
export const spanOf = (file: string, code: string, span: { start: number; end: number }): CodeSpan => ({
  file,
  line: lineOf(code, span.start),
  start: span.start,
  end: span.end,
});

/** Lets go of each file's style tags, once a map's been read. */
export function forgetStyleTags(): void {
  styleTags.clear();
}
