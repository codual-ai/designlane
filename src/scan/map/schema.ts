/**
 * The shape of a coding agent's map (version 1, the one `designlane prompt` asks for), and what a check of it gives
 * back: each entry confirmed, or left out with a kind of reason that stays the same from release to release.
 *
 * For example, `"Theme.surface": { "light": { "value": "#121212", "at": "Theme.swift:12" } }` is an entry in shape.
 * One whose place has no line (`"at": "Theme.swift"`) isn't: it's left out as `invalid-entry`, and the rest of the
 * map is still checked.
 */

import path from "node:path";
import { z } from "zod";
import type { ScanResult } from "../types.js";

/** Where the map says something is written: a file, relative to the app's folder, and a 1-based line. */
const PlaceSchema = z
  .string()
  .regex(/^[^:]+:\d+$/, "a place is written `file:line`, like `Shared/Theme.swift:12`");

const ColorValueSchema = z.object({ value: z.string(), at: PlaceSchema });

export const ColorSchema = z.object({
  light: ColorValueSchema,
  dark: ColorValueSchema.optional(),
});

export const NumberSchema = z.object({ value: z.number().nonnegative(), at: PlaceSchema });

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

export const TextStyleSchema = z.object({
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
export function entriesInShape(json: unknown): { json: unknown; invalid: Unconfirmed[]; gives: Set<string> } {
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
