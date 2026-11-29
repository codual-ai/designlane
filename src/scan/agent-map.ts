/**
 * A coding agent's map of an app's design system: every token, and every component, with the place in the code it's
 * written. Designlane checks each one where the map says, with its own readers, and the tokens it bears out are the
 * app's design system: the map decides what the design system is, and the code what each value is.
 */

import path from "node:path";
import { z } from "zod";
import { type Color, showColor } from "../edit/color-value.js";
import { type Language, languageOf } from "../edit/notation.js";
import { colorOf } from "../frameworks/css-color.js";
import { withOpacityRounded } from "../frameworks/swiftui-colors.js";
import { listFiles, readText, realPathInside } from "./files.js";
import {
  arrayElement,
  bracketsOpenAt,
  colorValue,
  type Definition,
  definitionAt as definitionOnLine,
  definitionsAt,
  type Found,
  type FoundColor,
  forgetScopes,
  holdsColor,
  importedName,
  importsOf,
  isAssetCatalog,
  keyHolding,
  lineAt,
  lineStartsOf,
  memberAt,
  memberString,
  namedBefore,
  numberValue,
  onlyReadIn,
  outsideValues,
  ownerHolding,
  readsOf,
  sizeName,
  type TextStyleValue,
  textStyleValue,
  valueAfter,
  withoutComments,
} from "./map-values.js";
import type {
  CodeSpan,
  ColorTheme,
  ColorToken,
  DesignTokens,
  FrameworkScan,
  ScaleStep,
  ScanResult,
  TypeLocations,
  TypeStyle,
  ValueLocation,
} from "./types.js";

/** Where the map says something is written: a file, relative to the app's folder, and a 1-based line. */
const PlaceSchema = z
  .string()
  .regex(/^[^:]+:\d+$/, "a place is written `file:line`, like `Shared/Theme.swift:12`");

const ColorValueSchema = z.object({ value: z.string(), at: PlaceSchema });

const ColorSchema = z.object({
  light: ColorValueSchema,
  dark: ColorValueSchema.optional(),
});

const NumberSchema = z.object({ value: z.number().nonnegative(), at: PlaceSchema });

export const AGENT_WEIGHTS = [
  "thin",
  "ultraLight",
  "light",
  "regular",
  "medium",
  "semibold",
  "bold",
  "heavy",
  "black",
] as const;

const TextStyleSchema = z.object({
  family: z.string().optional(),
  size: z.number().positive().optional(),
  weight: z.enum(AGENT_WEIGHTS).optional(),
  at: PlaceSchema,
});

const ComponentSchema = z.object({
  category: z.string(),
  parameters: z.array(z.string()).default([]),
  at: PlaceSchema,
});

/** Version 1 of the map: the shape `designlane prompt` asks an agent to write. */
export const AgentMapSchema = z.object({
  version: z.literal(1),
  /** The app's themes beside its default one (`Sepia`), whose colors `themes` gives. */
  themes: z.record(z.string(), z.record(z.string(), ColorSchema)).default({}),
  colors: z.record(z.string(), ColorSchema).default({}),
  textStyles: z.record(z.string(), TextStyleSchema).default({}),
  spacing: z.record(z.string(), NumberSchema).default({}),
  radii: z.record(z.string(), NumberSchema).default({}),
  components: z.record(z.string(), ComponentSchema).default({}),
});
export type AgentMap = z.infer<typeof AgentMapSchema>;

/** Each section's entry schema, by the section's name. */
const ENTRY_SCHEMAS = {
  colors: ColorSchema,
  textStyles: TextStyleSchema,
  spacing: NumberSchema,
  radii: NumberSchema,
  components: ComponentSchema,
} as const;

/** `json` with each entry its section's schema refuses taken out, and each of those as left out, with why: one
 * malformed entry (a theme's color with only a dark value) costs that entry, not the whole map. */
function entriesInShape(json: unknown): { json: unknown; invalid: Unconfirmed[]; gives: Set<string> } {
  if (typeof json !== "object" || json === null) return { json, invalid: [], gives: new Set() };
  // The sections the map gives entries in, as written: one whose every entry is malformed still leads its kind.
  const gives = new Set(
    Object.entries(json).flatMap(([section, entries]) =>
      typeof entries === "object" && entries !== null && Object.keys(entries).length > 0 ? [section] : [],
    ),
  );
  const invalid: Unconfirmed[] = [];
  const kept = (entries: unknown, schema: z.ZodType, label: (reference: string) => string) => {
    // A section that isn't a record of entries (`colors: [{}]`) is left for the map's schema to refuse.
    if (typeof entries !== "object" || entries === null || Array.isArray(entries)) return entries;
    const valid: [string, unknown][] = [];
    for (const [reference, entry] of Object.entries(entries)) {
      const checked = schema.safeParse(entry);
      if (checked.success) valid.push([reference, entry]);
      else {
        const why = `it isn't in the map's shape: ${z.prettifyError(checked.error).replace(/\s+/g, " ")}`;
        invalid.push({ reference: label(reference), at: placeIn(entry), kind: "invalid-entry", why });
      }
    }
    return Object.fromEntries(valid);
  };
  const map: Record<string, unknown> = { ...json };
  for (const [section, schema] of Object.entries(ENTRY_SCHEMAS))
    if (section in map) map[section] = kept(map[section], schema, (r) => r);
  if (typeof map.themes === "object" && map.themes !== null && !Array.isArray(map.themes))
    map.themes = Object.fromEntries(
      Object.entries(map.themes).map(([theme, colors]) => [
        theme,
        kept(colors, ColorSchema, (r) => `${theme}: ${r}`),
      ]),
    );
  return { json: map, invalid, gives };
}

/** The first place an entry gives, its own or its light or dark value's: `""` when it gives none. */
function placeIn(entry: unknown): string {
  const at = (value: unknown) =>
    typeof value === "object" && value !== null && "at" in value && typeof value.at === "string"
      ? value.at
      : undefined;
  const values = typeof entry === "object" && entry !== null ? Object.values(entry) : [];
  return at(entry) ?? values.map(at).find(Boolean) ?? "";
}

/** Whether `json` is a map, version 1 or later, rather than the first, unversioned agent file. */
export const isMap = (json: unknown): boolean =>
  typeof json === "object" && json !== null && "version" in json;

/** A place the map gives: the file and the line. */
export function placeOf(at: string): { file: string; line: number } {
  const colon = at.lastIndexOf(":");
  // One spelling for each file: `./src/theme.ts` and `src/../src/theme.ts` are `src/theme.ts`.
  const file = path.posix.normalize(at.slice(0, colon)).replace(/^\.\//, "");
  return { file, line: Number(at.slice(colon + 1)) };
}

/** Why a map's entry wasn't confirmed, as a kind that stays the same release to release: what an agent fixing its
 * map, or a tool grouping them, goes by. */
export const UNCONFIRMED_KINDS = {
  "outside-app": "the file isn't in the app's folder",
  "unread-file": "Designlane doesn't read this kind of file",
  "no-line": "the file has no such line",
  "no-definition": "nothing of that name is defined at the line",
  "invalid-entry": "the entry isn't in the map's shape",
  "invalid-value": "the map's value isn't a color",
  "other-value": "the code there gives another value",
  "no-color": "no color is written there whole",
  "no-number": "no number is written there whole",
  "no-size": "no size is written there",
  "no-family": "the family isn't written there",
  "no-weight": "the weight isn't written there",
  "no-size-or-family": "the map gives neither a size nor a family",
  "unread-name": "it's written as a name Designlane couldn't read",
  "no-component": "no view of that name is declared there",
  "no-parameter": "the component doesn't take that parameter",
} as const;
export type UnconfirmedKind = keyof typeof UNCONFIRMED_KINDS;

/** A map's entry Designlane couldn't confirm where the map says it's written, and why. */
export interface Unconfirmed {
  /** How the code refers to it (`Theme.surface`), with its theme (`Sepia: Theme.surface`) for a theme's color. */
  reference: string;
  at: string;
  kind: UnconfirmedKind;
  why: string;
}

export type MapComponent = z.infer<typeof ComponentSchema>;

/** A token Designlane's own readers found that the map doesn't list, by its reference or its place: one the agent
 * may have missed, for it to look at. Designlane's readers list some that aren't tokens too. */
export interface Unlisted {
  kind: "color" | "textStyle" | "spacing" | "radius";
  reference: string;
  at: string;
  /** `#rrggbb[aa]` for a color, a number for a step, and the size, family and weight read for a text style. */
  value: string | number;
}

export interface MapReading {
  scan: ScanResult;
  /** The map's components, by name, for the catalog to check: its readers read a view's declaration. */
  components: Record<string, MapComponent>;
  confirmed: number;
  unconfirmed: Unconfirmed[];
  unlisted: Unlisted[];
}

/** What a map's entries are checked against: each file's text, read once, from inside the app's folder only. */
type Texts = (file: string) => Promise<string | undefined>;

/** The app's code: each file's text, and its files, listed once, for a name defined in a file other than where it's
 * written. */
interface Code {
  texts: Texts;
  /** Each file's text as written, its comments kept: what TypeScript's parser reads. */
  originals: Texts;
  files: () => Promise<string[]>;
}

/** The scan with the map's design system in place of what Designlane found of the same kinds: its colors and themes,
 * text styles, spacing and corner radii, each one the code bears out where the map says it's written. A kind the map
 * gives none of is left as Designlane read it. */
export async function applyMap(scan: ScanResult, json: unknown): Promise<MapReading> {
  try {
    return await readMap(scan, json);
  } finally {
    // Each file's line starts, scopes and family names are kept while one map is read, then let go.
    forgetScopes();
    familyNames.clear();
    styleTags.clear();
    importCountCache.clear();
    appFiles = undefined;
    fileWords.clear();
  }
}

async function readMap(scan: ScanResult, json: unknown): Promise<MapReading> {
  // An entry not in the map's shape is left out, and says why; the rest of the map is still checked.
  const { json: inShape, invalid, gives } = entriesInShape(json);
  const parsed = AgentMapSchema.safeParse(inShape);
  if (!parsed.success)
    throw new Error(`the agent's map isn't in the expected shape: ${z.prettifyError(parsed.error)}`);
  const map = parsed.data;
  const [framework, ...others] = scan.frameworks;
  if (!framework) throw new Error("no app code to read the agent's map against");
  if (others.length)
    throw new Error("this repo has more than one app: run designlane and the agent in one app's folder");
  const cache = new Map<string, Promise<string | undefined>>();
  const originalCache = new Map<string, Promise<string | undefined>>();
  const originals: Texts = (file) => {
    let text = originalCache.get(file);
    if (!text) {
      text = realPathInside(scan.root, file).then((real) => (real ? readText(real) : undefined));
      originalCache.set(file, text);
    }
    return text;
  };
  const texts: Texts = (file) => {
    let text = cache.get(file);
    if (!text) {
      // Read once, its comments blanked once: each of the file's entries reads the same code.
      const language = languageOf(file);
      text = originals(file).then((read) =>
        read !== undefined && language ? withoutComments(read, language) : read,
      );
      cache.set(file, text);
    }
    return text;
  };
  let listed: Promise<string[]> | undefined;
  const files = () => {
    listed ??= listFiles(scan.root).then((list) => list.files.map((f) => f.rel));
    return listed;
  };
  const code: Code = { texts, originals, files };
  const unconfirmed: Unconfirmed[] = [...invalid];
  let confirmed = 0;
  const known = framework.tokens;
  const usesOf = (reference: string, from: { reference?: string; uses: number }[]) =>
    from.find((t) => t.reference === reference)?.uses ?? 0;

  // Each color read, by how the code refers to it, so a color written as another's name (`primary = Purple40`) is
  // read through it: Designlane's own first, then the map's as each is confirmed.
  const base = new Names();
  for (const c of known.colors) {
    const light = c.locations?.light;
    if (c.reference && light)
      base.add(
        c.reference,
        // One read with a dark of its own is one of a pair: a name given only its light doesn't stand for its dark.
        c.dark && c.locations?.dark
          ? {
              light: { value: c.light, location: light, pair: true },
              dark: { value: c.dark, location: c.locations.dark, pair: true },
            }
          : { light: { value: c.light, location: light }, dark: { value: c.light, location: light } },
        c.kind === "asset",
      );
  }
  // Two assets of a name, or of a path, in the app's catalogs leave either one's symbol unread, though Designlane
  // kept one of them as the app's color.
  if (known.colors.some((c) => c.kind === "asset")) {
    const seen = new Set<string>();
    for (const place of (await files()).flatMap((f) => assetPlace(f) ?? [])) {
      for (const key of assetKeys(place)) {
        if (seen.has(key)) base.ambiguousAsset(key);
        seen.add(key);
      }
    }
  }

  const colorsOf = async (
    entries: Record<string, z.infer<typeof ColorSchema>>,
    names: Names,
    theme?: string,
  ) => {
    const out: ColorToken[] = [];
    const label = (reference: string) => (theme ? `${theme}: ${reference}` : reference);
    let pending = Object.entries(entries);
    // Read until a pass confirms no more: a color may be written as the name of one later in the map, which is read
    // first, before one of the same name read already (a theme's own `accent` before the default theme's).
    let waiting = true;
    while (pending.length > 0) {
      const later: typeof pending = [];
      const unread = new Set(waiting ? pending.flatMap(([r]) => [r, nameOf(r)]) : []);
      for (const [reference, color] of pending) {
        const light = await colorAt(texts, reference, color.light, names, "light", unread);
        const dark = color.dark && (await colorAt(texts, reference, color.dark, names, "dark", unread));
        const failed = [light, dark].find((r) => r !== undefined && "why" in r);
        if (failed && "why" in failed) {
          if ("waiting" in failed) later.push([reference, color]);
          else
            unconfirmed.push({
              reference: label(reference),
              at: failed.at,
              kind: failed.kind,
              why: failed.why,
            });
          continue;
        }
        if ("why" in light || (dark && "why" in dark)) continue;
        const { file, line } = placeOf(color.light.at);
        out.push({
          name: nameOf(reference),
          light: light.value,
          ...(dark && { dark: dark.value }),
          source: file,
          reference,
          line,
          kind: isAssetCatalog(file) ? "asset" : "code",
          uses: usesOf(reference, known.colors),
          locations: { light: light.location, ...(dark && { dark: dark.location }) },
        });
        // A color given one value is that in both appearances; one given a light and a dark, the dark only if read.
        names.add(reference, { light, ...((dark || !light.pair) && { dark: dark || light }) });
        confirmed++;
      }
      if (later.length === pending.length && waiting) {
        waiting = false;
        continue;
      }
      if (later.length === pending.length) {
        for (const [reference, color] of later)
          unconfirmed.push({
            reference: label(reference),
            at: color.light.at,
            kind: "unread-name",
            why: "it's written as the name of a color Designlane couldn't confirm",
          });
        break;
      }
      pending = later;
      waiting = true;
    }
    return out;
  };

  const colors = await colorsOf(map.colors, base);
  const themes: ColorTheme[] = [];
  // A theme's colors are read through its own, then the default theme's.
  for (const [name, entries] of Object.entries(map.themes))
    themes.push({ name, colors: await colorsOf(entries, new Names(base), name) });

  const typeStyles: TypeStyle[] = [];
  for (const [reference, style] of Object.entries(map.textStyles)) {
    const read = await textStyleAt(code, reference, style);
    if ("why" in read) {
      unconfirmed.push({ reference, at: style.at, kind: read.kind, why: read.why });
      continue;
    }
    // Only what the code bears out: a part Designlane couldn't read there is left out, not taken from the map.
    const proven = (part: StylePart) => !read.unread.includes(part);
    const family = style.family && proven("family") ? style.family : undefined;
    const weight = style.weight && proven("weight") ? style.weight : undefined;
    const inherits = [...(family ? [] : ["family" as const]), ...(weight ? [] : ["weight" as const])];
    typeStyles.push({
      name: nameOf(reference),
      kind: "app",
      family: family && PLATFORM_FONT.test(family) ? "System" : (family ?? ""),
      ...(style.size !== undefined && proven("size") && { size: style.size }),
      weight: weight ?? "regular",
      ...(inherits.length > 0 && { inherits }),
      reference,
      uses: usesOf(reference, known.typeStyles),
      locations: read.locations,
    });
    confirmed++;
  }

  const stepsOf = async (entries: Record<string, z.infer<typeof NumberSchema>>, scanned: ScaleStep[]) => {
    const out: ScaleStep[] = [];
    for (const [reference, step] of Object.entries(entries)) {
      const read = await numberAt(texts, reference, step);
      if ("why" in read) {
        unconfirmed.push({ reference, at: step.at, kind: read.kind, why: read.why });
        continue;
      }
      const { file, line } = placeOf(step.at);
      out.push({
        name: nameOf(reference),
        value: step.value,
        reference,
        source: file,
        line,
        uses: usesOf(reference, scanned),
        location: read.location,
      });
      confirmed++;
    }
    return out.sort((a, b) => a.value - b.value);
  };
  const spacing = await stepsOf(map.spacing, known.scales?.spacing ?? []);
  const radii = await stepsOf(map.radii, known.scales?.radii ?? []);

  // The map leads where it gives a kind: Designlane's named tokens of that kind give way to it, and values written
  // without a name, which the map doesn't list, stay for drift.
  const tokens: DesignTokens = {
    ...known,
    colors: gives.has("colors")
      ? [...colors, ...known.colors.filter((c) => c.kind === "inline")]
      : known.colors,
    ...(gives.has("themes") && { themes }),
    typeStyles: gives.has("textStyles")
      ? [...typeStyles, ...known.typeStyles.filter((s) => s.kind !== "app")]
      : known.typeStyles,
  };
  const scales = {
    spacing: gives.has("spacing") ? spacing : (known.scales?.spacing ?? []),
    radii: gives.has("radii") ? radii : (known.scales?.radii ?? []),
  };
  if (scales.spacing.length > 0 || scales.radii.length > 0) tokens.scales = scales;
  else delete tokens.scales;
  const merged: FrameworkScan = { ...framework, tokens };
  return {
    scan: { ...scan, frameworks: [merged] },
    components: map.components,
    confirmed,
    unconfirmed,
    unlisted: unlistedBy(map, known),
  };
}

/** Designlane's named tokens the map lists neither by reference nor at their place: a theme's under its name
 * (`Desert: ColorSet.tint`). A place only stands for a token when Designlane read one token there. */
function unlistedBy(map: AgentMap, known: DesignTokens): Unlisted[] {
  const place = (location?: { file: string; line: number }) =>
    location && `${location.file}:${location.line}`;
  // Each with the places it's found at, and its theme, to tell it by.
  const read: (Unlisted & { places: string[]; theme?: string })[] = [];
  const colorsOf = (colors: ColorToken[], theme?: string) => {
    for (const c of colors) {
      if (!c.reference) continue;
      // Where it's declared, for the agent to give, and to tell it by: not the line of a color its name reaches.
      const declared = c.line === undefined ? place(c.locations?.light) : `${c.source}:${c.line}`;
      const places = declared ? [declared] : [];
      const [at] = places;
      const reference = theme ? `${theme}: ${c.reference}` : c.reference;
      if (at) read.push({ kind: "color", reference, at, value: c.light, places, ...(theme && { theme }) });
    }
  };
  colorsOf(known.colors);
  for (const theme of known.themes ?? []) colorsOf(theme.colors, theme.name);
  for (const s of known.typeStyles) {
    // Each part where the style writes it: a size written as a name is where the name is, not its constant's line.
    const places = Object.values(s.locations ?? {})
      .flatMap((l) => (l ? [place(l.via?.[0] ?? l) ?? ""] : []))
      .sort((a, b) => placeOf(a).line - placeOf(b).line);
    const [at] = places;
    if (s.kind === "app" && s.reference && at)
      read.push({ kind: "textStyle", reference: s.reference, at, value: typeValue(s), places });
  }
  for (const [kind, steps] of [
    ["spacing", known.scales?.spacing ?? []],
    ["radius", known.scales?.radii ?? []],
  ] as const)
    for (const step of steps) {
      const places = [
        `${step.source}:${step.line}`,
        ...(place(step.location) ? [place(step.location) ?? ""] : []),
      ];
      read.push({ kind, reference: step.reference, at: places.at(-1) ?? "", value: step.value, places });
    }

  // Each by its names, however they're written, and a theme's under its theme.
  const listedReferences = new Set([
    ...Object.keys(map.colors).map((r) => spelled(r)),
    ...Object.entries(map.themes).flatMap(([theme, colors]) =>
      Object.keys(colors).map((r) => `${theme}: ${spelled(r)}`),
    ),
    ...[map.textStyles, map.spacing, map.radii].flatMap((kind) => Object.keys(kind).map((r) => spelled(r))),
  ]);
  const listedAs = (t: { reference: string; theme?: string }) =>
    t.theme ? `${t.theme}: ${spelled(t.reference.slice(t.theme.length + 2))}` : spelled(t.reference);
  const listedPlaces = new Set([
    ...Object.values(map.colors).flatMap((c) => [c.light.at, ...(c.dark ? [c.dark.at] : [])]),
    ...Object.values(map.themes).flatMap((t) =>
      Object.values(t).flatMap((c) => [c.light.at, ...(c.dark ? [c.dark.at] : [])]),
    ),
    ...[map.textStyles, map.spacing, map.radii].flatMap((kind) => Object.values(kind).map((e) => e.at)),
  ]);
  const tokensAt = new Map<string, number>();
  for (const t of read) for (const p of new Set(t.places)) tokensAt.set(p, (tokensAt.get(p) ?? 0) + 1);
  // A text style written over several lines is listed at its first line, not its parts': the map gives one of its
  // name in its file, its reference the end of the other's (`body` for `typography.body`).
  const listedStyles = new Set<string>();
  const endingListedStyles = new Set<string>();
  for (const [reference, style] of Object.entries(map.textStyles)) {
    const { file } = placeOf(style.at);
    listedStyles.add(`${file}|${spelled(reference)}`);
    for (const ending of endings(reference)) endingListedStyles.add(`${file}|${ending}`);
  }
  const styleListed = (t: Unlisted & { places: string[] }) =>
    t.kind === "textStyle" &&
    t.places.some((p) => {
      const { file } = placeOf(p);
      return (
        endingListedStyles.has(`${file}|${spelled(t.reference)}`) ||
        endings(t.reference).some((ending) => listedStyles.has(`${file}|${ending}`))
      );
    });
  return read
    .filter(
      (t) =>
        !listedReferences.has(listedAs(t)) &&
        !t.places.some((p) => listedPlaces.has(p) && tokensAt.get(p) === 1) &&
        !styleListed(t),
    )
    .map(({ places: _, theme: __, ...t }) => t);
}

/** A reference's names, one way however they're written, each kept apart: the same for `typography['body-large']` and
 * `typography["body-large"]`, not for `typography['body.large']` and `typography.body.large`. */
const spelled = (reference: string) => JSON.stringify(namesOf(reference));

/** A reference and each of its endings, name by name, however the names are written: `typography.body` and `body`;
 * `typography["body-large"]` and `body-large`; never `ody`. */
const endings = (reference: string) =>
  namesOf(reference).map((_, i, names) => JSON.stringify(names.slice(i)));

/** A text style's values as Designlane read them: `17 Inter semibold`. */
const typeValue = (s: TypeStyle) =>
  [
    s.size,
    s.inherits?.includes("family") ? undefined : s.family,
    s.inherits?.includes("weight") ? undefined : s.weight,
  ]
    .filter(Boolean)
    .join(" ");

/** The last name in a reference: `surface` in `Theme.surface`, `md` in `spacing.md`. */
const nameOf = (reference: string) => namesOf(reference).at(-1) ?? reference;

/** A reference's names, a bracket's string or number as one: `textSizes['10pt']` is `textSizes`, `10pt`;
 * `space[1]` is `space`, `1`. */
const namesOf = (reference: string) =>
  [...reference.matchAll(/\[\s*["']([^"']+)["']\s*\]|\[\s*(\d+(?:\.\d+)?)\s*\]|[A-Za-z_$][\w$-]*/g)].map(
    (m) => m[1] ?? m[2] ?? m[0],
  );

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

type Failure = { kind: UnconfirmedKind; why: string; at: string };
type Read<T> = T | Failure;

/** The definition the map's entry is at, its file's text with comments blanked, or why there's none. */
async function definitionAt(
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
  const whole = onLine?.name.replace(/^--/, "") === names[0];
  const isPath = (language === "js" || language === "json") && isDashedPath(nameOf(reference));
  const dashed =
    isStyle || whole || !isPath ? undefined : dashedKey(file, code, line, language, reference, appearance);
  const found = isStyle || whole || !isPath ? onLine : dashed;
  // A style is only the one of its exact name: not `TitleLarge` for `Title`.
  const definition = isStyle && found?.name !== style ? undefined : found;
  // JSON is only data, so its key is the name: no `primaryDisabled` for `colors.primary`.
  const named = language !== "json" || dashed !== undefined || names.includes(definition?.name ?? "");
  if (!definition || !named || !keyOfOwner(file, code, language, reference, definition))
    return { kind: "no-definition", why: `no ${nameOf(reference)} is defined there`, at };
  return { file, line, code, definition };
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
function bracketKey(reference: string): { key: string; owner: string; index?: number } | undefined {
  const bracket = /\[\s*(?:(["'])([^"'\]]+)\1|(\d+(?:\.\d+)?))\s*\]$/.exec(reference);
  if (!bracket) return undefined;
  // An unquoted number is the number's key, as JavaScript reads it: `[1.0]` is `1`.
  const key = bracket[2] ?? (bracket[3] === undefined ? "" : String(Number(bracket[3])));
  const owner = nameOf(reference.slice(0, bracket.index));
  return { key, owner, ...(bracket[3] && /^\d+$/.test(bracket[3]) && { index: Number(bracket[3]) }) };
}

/** Where a value is written: its line is the one its text starts on, which may be below the map's. */
const locationOf = (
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

/** A color read, and where its value is written: one of a light and a dark given together, for `pair`. */
interface Located {
  value: string;
  location: ValueLocation;
  pair?: boolean;
  /** Each way the value may be written, when it's reached through opacity that isn't a whole byte: the value's
   * opacity rounded down and up. */
  writtenAs?: string[];
}

interface ReadColor {
  light: Located;
  dark?: Located;
}

/** The colors read so far, by how the code refers to each, so another written as its name is read through it: by
 * its whole reference (`Theme.surface`), or, for a name written bare (`surface`), by its last name when only one
 * color has it. */
class Names {
  private readonly byReference = new Map<string, ReadColor>();
  private readonly byName = new Map<string, Set<string>>();
  /** Asset catalog colors as read from their catalogs, by the key of their name (`name:bone`) and of their path in
   * the catalog (`path:base/bone`), with whether two of the key differ. */
  private readonly assets = new Map<string, { read?: ReadColor; ambiguous: boolean }>();
  constructor(private readonly parent?: Names) {}

  /** `asset`: Designlane read it from an asset catalog, whose files say which asset it is. */
  add(reference: string, read: ReadColor, asset = false) {
    this.byReference.set(reference, read);
    const name = nameOf(reference);
    this.byName.set(name, (this.byName.get(name) ?? new Set()).add(reference));
    // An asset is the one its catalog's files say, whatever the reference calls it, as Designlane read it there:
    // not a pair a map puts together, nor a color reached through it.
    const place = asset ? assetPlace(read.light.location.file) : undefined;
    for (const key of place ? assetKeys(place) : []) {
      const known = this.assets.get(key);
      if (!known) this.assets.set(key, { read, ambiguous: false });
      else if (!known.read || !sameColor(known.read, read)) known.ambiguous = true;
    }
  }

  /** Marks the assets of a key as more than one, which leaves its symbol unread. */
  ambiguousAsset(key: string) {
    const known = this.assets.get(key);
    if (known) known.ambiguous = true;
    else this.assets.set(key, { ambiguous: true });
  }

  /** Whether `name` is of a color read here, not in a theme this one's read through. */
  has(name: string): boolean {
    return this.byReference.has(name) || this.byName.has(name);
  }

  get(name: string): ReadColor | undefined {
    // An Android resource (`@color/blue_500`) is only that resource, however it's referred to: never a constant of
    // its name in code.
    const resource = /^@color\/(\w+)$/.exec(name)?.[1];
    // An asset's symbol is only an asset's color, never a constant of its name: Xcode's (`asset:bone`) of any
    // folder, SwiftGen's (`asset:/Base/bone`) of the folders it names.
    const symbol = /^asset:([\w/]+)$/.exec(name)?.[1];
    if (symbol) {
      const key = symbol.startsWith("/") ? `path:${symbol.slice(1)}` : `name:${symbol}`;
      const asset = this.assets.get(key);
      if (asset) return asset.ambiguous ? undefined : asset.read;
      return this.parent?.get(name);
    }
    const references = resource
      ? [`@color/${resource}`, `R.color.${resource}`]
      : this.byReference.has(name) || name.includes(".")
        ? [name]
        : [...(this.byName.get(name) ?? [])];
    const read = references.flatMap((r) => this.byReference.get(r) ?? []);
    const [first] = read;
    // Two references to one color (`R.color.accent` and `@color/accent`) are one, not two of the name.
    if (first && read.every((r) => sameColor(r, first))) return first;
    if (read.length > 1) return undefined;
    return this.parent?.get(name);
  }
}

/** An asset catalog color's name and folders in its catalog, from its file:
 * `Colors.xcassets/ZDesign/Base/Bone.colorset/Contents.json` is `Bone` in `ZDesign/Base`. */
function assetPlace(file: string): { name: string; folders: string[] } | undefined {
  const path = file.split("/");
  const catalog = path.findLastIndex((part) => part.endsWith(".xcassets"));
  const colorset = path.at(-2);
  if (catalog < 0 || path.at(-1) !== "Contents.json" || !colorset?.endsWith(".colorset")) return undefined;
  return { name: colorset.slice(0, -".colorset".length), folders: path.slice(catalog + 1, -2) };
}

/** The keys an asset is found by: its symbol's name, and its symbol's whole path in its catalog. */
const assetKeys = (place: { name: string; folders: string[] }) => [
  `name:${memberName(place.name)}`,
  `path:${[...place.folders.map(typeName), memberName(place.name)].join("/")}`,
];

/** The symbol Xcode and SwiftGen generate for an asset's name: its words joined, each capitalized but the first,
 * which starts lowercase: `blue500Light` for `Blue500Light`, `brandPrimary` for `brand-primary`. */
const memberName = (name: string) => {
  const joined = typeName(name);
  return joined.charAt(0).toLowerCase() + joined.slice(1);
};

/** The type SwiftGen generates for a folder's name: its words joined, each capitalized: `ZDesign`, `BrandColors`. */
const typeName = (name: string) =>
  name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");

/** Whether two colors read are one: the same values, light and dark, written in the same places. */
function sameColor(a: ReadColor, b: ReadColor): boolean {
  const same = (x?: Located, y?: Located) =>
    x?.value === y?.value && x?.location.file === y?.location.file && x?.location.start === y?.location.start;
  return same(a.light, b.light) && same(a.dark, b.dark);
}

async function colorAt(
  texts: Texts,
  reference: string,
  given: { value: string; at: string },
  names: Names,
  appearance: "light" | "dark",
  unread: Set<string>,
): Promise<Read<Located> | (Failure & { waiting: true })> {
  const value = colorOf(given.value);
  if (!value) return { kind: "invalid-value", why: `${given.value} isn't a color`, at: given.at };
  const at = await definitionAt(texts, reference, given.at, appearance);
  if ("why" in at) return at;
  const written = colorValue(at.file, at.code, at.definition, appearance);
  if (!written) return { kind: "no-color", why: "no color is written there", at: given.at };
  if ("name" in written) {
    // A color written as another's name: its value is where that one's is, reached through this name.
    const self = written.name === reference || written.name === nameOf(reference);
    const target =
      unread.has(written.name) && !self && !names.has(written.name) ? undefined : names.get(written.name);
    if (!target)
      return {
        kind: "unread-name",
        why: `${written.name} isn't a color Designlane read`,
        at: given.at,
        waiting: true,
      };
    const through = appearance === "dark" ? target.dark : target.light;
    if (!through)
      return {
        kind: "unread-name",
        why: `${written.name}'s dark color isn't one Designlane read`,
        at: given.at,
      };
    // With opacity after the name, the color is that one's at the opacity the calls give it, rounded either way. The
    // value kept is Designlane's own rounding, so a name built on this one starts from it, not from the map's.
    const { value: reached, writtenAs } = written.opacity
      ? withOpacityRounded(through.value, written.opacity)
      : { value: through.value, writtenAs: through.writtenAs ?? [through.value] };
    if (!writtenAs.includes(value))
      return {
        kind: "other-value",
        why: written.opacity
          ? `${written.name} at that opacity is ${reached}, not ${value}`
          : `${written.name} is ${through.value} there, not ${value}`,
        at: given.at,
      };
    const via = spanOf(at.file, at.code, written);
    return {
      value: reached,
      ...(writtenAs.length > 1 && { writtenAs }),
      location: { ...through.location, via: [via, ...(through.location.via ?? [])] },
      ...((at.definition.ofPair || written.ofPair || through.pair) && { pair: true }),
    };
  }
  const found: FoundColor[] = "colors" in written ? written.colors : written[appearance];
  const match = found.find((f) => holdsColor(f.value, value) || f.writtenAs?.includes(value));
  // One with opacity calls after it is Designlane's own rounding, and each way it may be written, for a name built on
  // it to match either.
  const pair = !("colors" in written) || at.definition.ofPair;
  if (match?.writtenAs)
    return {
      value: showColor(match.value),
      writtenAs: match.writtenAs,
      location: locationOf(at.file, at.code, match),
      ...(pair && { pair: true }),
    };
  if (match) return { value, location: locationOf(at.file, at.code, match), ...(pair && { pair: true }) };
  const there = found[0];
  return there
    ? {
        kind: "other-value",
        why: `the code there writes ${showColor(there.value as Color)}, not ${value}`,
        at: given.at,
      }
    : { kind: "no-color", why: "no color is written there", at: given.at };
}

async function numberAt(
  texts: Texts,
  reference: string,
  given: { value: number; at: string },
): Promise<Read<{ location: ValueLocation }>> {
  const at = await definitionAt(texts, reference, given.at);
  if ("why" in at) return at;
  // An array's element by its index (`space[1]` in `space = [0, 2, 4]` is 2), or a key given in brackets
  // (`spacing[1]` in `spacing = { 1: 4 }`), which definitionAt checked is the object's.
  const bracket = bracketKey(reference);
  const isKey = bracket !== undefined && at.definition.name === bracket.key;
  const element =
    bracket?.index === undefined || isKey ? undefined : arrayElement(at.code, at.definition, bracket.index);
  // An index into the array that gives no element (past its end, after a spread) is no number at all.
  if (bracket && !isKey && !element)
    return { kind: "no-number", why: "no number is written there whole", at: given.at };
  // Either is its number whole: not one in an object it is (`[0, { size: 4 }]`, `{ 1: { size: 4 } }`).
  const found = element
    ? numberValue(at.code, element, undefined, false)
    : isKey
      ? numberValue(at.code, at.definition, undefined, false)
      : numberValue(at.code, at.definition, nameOf(reference));
  if (found?.value === given.value) return { location: locationOf(at.file, at.code, found) };
  return {
    kind: found ? "other-value" : "no-number",
    why: found
      ? `the code there writes ${found.value}, not ${given.value}`
      : "no number is written there whole",
    at: given.at,
  };
}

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

/** An Android module's folder, from one of its files: `core/ui` for `core/ui/src/main/res/values/dimens.xml`. */
const moduleOf = (file: string) => /^(.*?)\/?src\/[^/]+\/res\//.exec(file)?.[1];

/** An owner's member, the whole expression: `fonts.bold`, `theme.fonts['heading']`; not `fonts.bold + ' 2'`. */
const MEMBER_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[\s*(?:'[^'\n]+'|"[^"\n]+"|\d+)\s*\])+$/;

/** A family name declared where Designlane doesn't read its string. */
const UNREAD_FAMILY: { unread: true } = Object.freeze({ unread: true });

/** The string a family's owner's member is, where the owner is declared: an object literal at the top level of the
 * file (`const fonts = { bold: 'Lato' }`), or of the one it's imported from, read to the member, the owner declared
 * once and only read in each. */
async function familyThroughName(
  code: Code,
  file: string,
  name: Found<string>,
): Promise<{ file: string; code: string; value: Found<string> | { unread: true } } | undefined> {
  // TypeScript reads the file as written: blanking its comments may damage code it would still parse.
  const text = await code.originals(file);
  const members = text === undefined ? undefined : memberAt(file, text, name);
  if (text === undefined || !members) return undefined;
  // Each name once per file while a map is read: many styles name the same family.
  const key = JSON.stringify([file, ...members]);
  if (familyNames.has(key)) return familyNames.get(key);
  const found = await memberFrom(code, file, text, members);
  familyNames.set(key, found);
  return found;
}

/** A member's string from the file's own top level, or else the file its owner is imported from. */
async function memberFrom(
  code: Code,
  file: string,
  text: string,
  members: string[],
): Promise<{ file: string; code: string; value: Found<string> | { unread: true } } | undefined> {
  const [owner = "", ...keys] = members;
  const imported = importedName(file, text, owner);
  // A file importing itself, or modules as it runs, may change its own owner under another name.
  const mine = await importCounts(code, file, text);
  if (!imported) {
    if (!mine || mine.has(file)) return { file, code: text, value: UNREAD_FAMILY };
    const own = memberString(file, text, members);
    return own === undefined
      ? undefined
      : { file, code: text, value: own === "unread" ? UNREAD_FAMILY : own };
  }
  // Imported: bound once in this file (its import) and only read here too.
  const source = memberString(file, text, members);
  if (source !== undefined) return { file, code: text, value: UNREAD_FAMILY };
  const target = await moduleFile(code, file, imported.module);
  const from = target === undefined ? undefined : await code.originals(target);
  const theirs =
    target === undefined || from === undefined ? undefined : await importCounts(code, target, from);
  const once =
    target !== undefined &&
    theirs !== undefined &&
    !theirs.has(target) &&
    // Nor one that imports from the using file, which may hand the owner back under another name.
    !theirs.has(file) &&
    (await importsFromOnce(code, file, text, target));
  if (target === undefined || from === undefined || !once || !onlyReadIn(file, text, owner)) return undefined;
  const value = memberString(
    target,
    from,
    [imported.name, ...keys],
    imported.name !== "default",
    readsOf(file, text, owner),
  );
  return { file: target, code: from, value: value && value !== "unread" ? value : UNREAD_FAMILY };
}

/** Whether a file imports from the app's file `target` by one name only, however its module is spelled
 * (`./fonts`, `./fonts.ts`), and not all of it (`* as all`): another name may change what this one reads. */
async function importsFromOnce(code: Code, file: string, text: string, target: string): Promise<boolean> {
  const counts = await importCounts(code, file, text);
  return counts !== undefined && counts.get(target) === 1;
}

/** How often a file imports from each app file it imports from, by name, however the module's spelled; a file
 * imported whole counts as many (`* as all`); none when the file imports modules as it runs. Found once per file. */
async function importCounts(
  code: Code,
  file: string,
  text: string,
): Promise<Map<string, number> | undefined> {
  if (importCountCache.has(file)) return importCountCache.get(file);
  const imports = importsOf(file, text);
  let counts: Map<string, number> | undefined;
  if (imports && !imports.dynamic) {
    counts = new Map();
    // A relative import that names no one file (`./fonts` with `fonts.ts` and `fonts/index.ts`) may be the owner's.
    let unresolved = false;
    const counted = async (module: string, by: number) => {
      const target = await moduleFile(code, file, module);
      if (target) counts?.set(target, (counts.get(target) ?? 0) + by);
      else if (module.startsWith(".")) unresolved = true;
    };
    for (const { module } of imports.named.values()) await counted(module, 1);
    for (const module of imports.whole) await counted(module, Number.POSITIVE_INFINITY);
    if (unresolved) counts = undefined;
  }
  importCountCache.set(file, counts);
  return counts;
}
const importCountCache = new Map<string, Map<string, number> | undefined>();

/** The app's file a relative import's module names: `./fonts` as `fonts.ts`, `fonts/index.ts`…; none for a package. */
async function moduleFile(code: Code, file: string, module: string): Promise<string | undefined> {
  if (!module.startsWith(".")) return undefined;
  const base = path.posix.join(path.posix.dirname(file), module);
  appFiles ??= new Set(await code.files());
  const files = appFiles;
  // A script's path names itself or its TypeScript source (`./fonts.js` is `fonts.ts`), as TypeScript resolves it,
  // never with another ending added; with two of them in the app, which is meant isn't told.
  const script = /\.(?:jsx?|mjs|cjs)$/.exec(base);
  if (script) {
    const stem = base.slice(0, script.index);
    const found = [base, ...(TYPESCRIPT_SOURCES[script[0]] ?? []).map((ending) => stem + ending)].filter(
      (f) => files.has(f),
    );
    return found.length === 1 ? found[0] : undefined;
  }
  // Likewise one file for a path without its ending: not both `fonts.ts` and `fonts/index.ts`.
  const found = IMPORT_ENDINGS.map((ending) => base + ending).filter((candidate) => files.has(candidate));
  return found.length === 1 ? found[0] : undefined;
}
let appFiles: Set<string> | undefined;
/** The TypeScript sources a script's extension stands for: `.mjs` is `.mts`, not `.ts`. */
const TYPESCRIPT_SOURCES: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};
const familyNames = new Map<string, Awaited<ReturnType<typeof familyThroughName>>>();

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

/** Where `written` (`fontScale.finePrint`) is defined with a value `read` reads, and only when that's one place:
 * in the file its owner is imported from (`import fontScale from './typography'`), or else in `file`, then in the
 * app's other files of its language. A name with owners counts only inside each of theirs, so neither
 * `lineHeightScale.finePrint` nor `dark.fontScale.finePrint` is taken for `light.fontScale.finePrint`. */
async function definedOnce<T>(
  code: Code,
  file: string,
  written: string,
  read: (code: string, definition: Definition) => T | undefined,
  within: (file: string) => boolean = () => true,
): Promise<{ file: string; code: string; value: T } | undefined> {
  const [name, ...owners] = namesOf(written).reverse();
  const language = languageOf(file);
  if (!name || !language) return undefined;
  const outer = owners.at(-1);
  const imported = outer ? await importOf(code, file, outer) : undefined;
  // An import Designlane can't follow (a package, an alias, `* as`) is no file to look in, nor any other.
  if (imported === null) return undefined;
  const chain = imported?.default ? [...owners.slice(0, -1), "default"] : owners;
  const word = new RegExp(`(?<![\\w$])${escapedName(name)}(?![\\w$])`, "g");
  const definedIn = async (other: string) => {
    const text = await code.texts(other);
    // A file that doesn't write the name: by its words for an identifier, else by its text (`10pt`).
    if (!text || !(IDENTIFIER.test(name) ? wordsOf(text).has(name) : text.includes(name))) return [];
    // Where it's written: from the file's words for an identifier, else by its text.
    const at = IDENTIFIER.test(name)
      ? (wordsOf(text).get(name) ?? [])
      : [...text.matchAll(word)].map((m) => m.index ?? 0);
    const lines = at.map((offset) => lineOf(text, offset));
    const opens = at.map((offset) => bracketsOpenAt(text, offset));
    return at.flatMap((offset, i) => {
      if (!ownedBy(text, opens[i] ?? [], chain)) return [];
      return definitionsAt(text, lines[i] ?? 1, language).flatMap((d) => {
        const value = d.name === name && d.start > offset ? read(text, d) : undefined;
        return value === undefined ? [] : [{ file: other, code: text, value }];
      });
    });
  };
  if (imported) {
    const found = await definedIn(imported.file);
    return found.length === 1 ? found[0] : undefined;
  }
  const own = within(file) ? await definedIn(file) : [];
  if (own.length > 0) return own.length === 1 ? own[0] : undefined;
  const others: { file: string; code: string; value: T }[] = [];
  for (const other of await code.files())
    if (other !== file && languageOf(other) === language && within(other))
      others.push(...(await definedIn(other)));
  // One in the file's own module first: an Android module's resources over another's.
  const module = moduleOf(file);
  const near = module === undefined ? [] : others.filter((o) => moduleOf(o.file) === module);
  if (near.length > 0) return near.length === 1 ? near[0] : undefined;
  return others.length === 1 ? others[0] : undefined;
}

/** Whether brackets opened at `open` (outermost first) are, from the innermost, those of each of `owners`
 * (innermost first): the owner named on the line its bracket opens, as in `fontScale = {`, `object Dimens {`,
 * `enum FontSize {`, `export default {`. */
function ownedBy(code: string, open: number[], owners: string[]): boolean {
  return owners.every((owner, i) => {
    const bracket = open[open.length - 1 - i];
    if (bracket === undefined) return false;
    const opening = code.slice(code.lastIndexOf("\n", bracket - 1) + 1, bracket);
    return new RegExp(`(?<![\\w$])${escapedName(owner)}(?![\\w$])`).test(opening);
  });
}

/** The app's file `file` imports `name` from, with a relative path: as its default export
 * (`import variables from './variables'`) or by name (`import { fontScale } from './typography'`). Undefined when
 * `file` doesn't import it, and null when it does in a way Designlane doesn't follow. */
async function importOf(
  code: Code,
  file: string,
  name: string,
): Promise<{ file: string; default: boolean } | null | undefined> {
  const text = await code.texts(file);
  const n = escapedName(name);
  const statement =
    text &&
    new RegExp(
      `\\bimport\\b${IN_IMPORT}*?(?<![\\w$])${n}(?![\\w$])${IN_IMPORT}*?\\bfrom\\s*(["'])([^"']+)\\1`,
    ).exec(text);
  if (!statement) return undefined;
  const isDefault = new RegExp(`^import\\s+(?:type\\s+)?${n}\\s*(?:,|from\\b)`).test(statement[0]);
  // Imported by its own name, not an alias's (`{ actual as fonts }`) nor under another (`{ fonts as other }`).
  const isNamed = new RegExp(`\\{[^}]*(?<![\\w$])(?<!\\bas\\s+)${n}(?![\\w$])(?!\\s+as\\b)[^}]*\\}`).test(
    statement[0],
  );
  const from = statement[2] ?? "";
  if ((!isDefault && !isNamed) || !from.startsWith(".")) return null;
  const base = path.posix.join(path.posix.dirname(file), from);
  const files = new Set(await code.files());
  const found = IMPORT_ENDINGS.map((ending) => base + ending).find((candidate) => files.has(candidate));
  return found ? { file: found, default: isDefault } : null;
}

/** A character of one import statement: not its end, nor the start of the next one. */
const IN_IMPORT = "(?:(?!\\bimport\\b)[^;])";

/** The files an import's path may name, by what's written after it. */
const IMPORT_ENDINGS = ["", ".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.js"];

/** An identifier, which a file's words tell whether it writes. */
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** The identifiers written in a file, each with where it's written, found once while a map is read: which files a
 * name may be defined in, and where. */
function wordsOf(text: string): Map<string, number[]> {
  const known = fileWords.get(text);
  if (known) return known;
  const words = new Map<string, number[]>();
  for (const m of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
    const at = words.get(m[0]);
    if (at) at.push(m.index);
    else words.set(m[0], [m.index]);
  }
  fileWords.set(text, words);
  return words;
}
const fileWords = new Map<string, Map<string, number[]>>();

/** A name written into a pattern as itself, whatever it holds: `fonts['[']`'s `[` too. */
const escapedName = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The line `at` is on, from the file's line starts. */
function lineOf(code: string, at: number): number {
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
const spanOf = (file: string, code: string, span: { start: number; end: number }): CodeSpan => ({
  file,
  line: lineOf(code, span.start),
  start: span.start,
  end: span.end,
});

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
const PLATFORM_FONT = /^(?:system|default)$/i;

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
async function textStyleAt(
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
type StylePart = "size" | "family" | "weight";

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
