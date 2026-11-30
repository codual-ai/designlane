/**
 * A coding agent's map of an app's design system: every token, and every component, with the place in the code it's
 * written. Designlane checks each one where the map says, with its own readers, and the tokens it bears out are the
 * app's design system: the map decides what the design system is, and the code what each value is.
 *
 * This file ties the checks together; each kind's is in `./map/`: `check-colors.ts`, `check-text-styles.ts`,
 * `check-numbers.ts`, and the `read-*.ts` readers they use.
 */

import { z } from "zod";
import { languageOf } from "../edit/notation.js";
import { listFiles, readText, realPathInside } from "./files.js";
import { forgetFollowedNames } from "./map/check-across-files.js";
import { assetKeys, assetPlace, colorAt, Names } from "./map/check-colors.js";
import { numberAt } from "./map/check-numbers.js";
import { type Code, forgetStyleTags, nameOf, type Texts } from "./map/check-places.js";
import { PLATFORM_FONT, type StylePart, textStyleAt } from "./map/check-text-styles.js";
import { unlistedBy } from "./map/check-unlisted.js";
import { forgetScopes, withoutComments } from "./map/code-text.js";
import { isAssetCatalog } from "./map/read-colors.js";
import { forgetParsedFiles } from "./map/read-js-source.js";
import {
  AgentMapSchema,
  type ColorSchema,
  entriesInShape,
  type MapReading,
  type NumberSchema,
  placeOf,
  type Unconfirmed,
} from "./map/schema.js";
import type {
  ColorTheme,
  ColorToken,
  DesignTokens,
  FrameworkScan,
  ScaleStep,
  ScanResult,
  TypeStyle,
} from "./types.js";

/** The scan with the map's design system in place of what Designlane found of the same kinds: its colors and themes,
 * text styles, spacing and corner radii, each one the code bears out where the map says it's written. A kind the map
 * gives none of is left as Designlane read it. */
export async function applyMap(scan: ScanResult, json: unknown): Promise<MapReading> {
  try {
    return await readMap(scan, json);
  } finally {
    // Each file's line starts, scopes and family names are kept while one map is read, then let go.
    forgetScopes();
    forgetParsedFiles();
    forgetFollowedNames();
    forgetStyleTags();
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
