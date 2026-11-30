/**
 * The tokens Designlane's own readers found that an agent's map leaves out, for the agent to look at: by reference and
 * by place, so one the map lists under another name isn't listed again.
 *
 * For example, if Designlane read `Theme.accent` and the map lists neither it nor its place, it's listed as
 * `unlisted` in `designlane/agent-check.json`. A token the map lists by its place, under any name, isn't, when it's the
 * only token Designlane read at that place.
 */

import type { ColorToken, DesignTokens, TypeStyle } from "../types.js";
import { namesOf } from "./check-places.js";
import { type AgentMap, placeOf, type Unlisted } from "./schema.js";

/** Designlane's named tokens the map lists neither by reference nor at their place: a theme's under its name
 * (`Desert: ColorSet.tint`). A place only stands for a token when Designlane read one token there. */
export function unlistedBy(map: AgentMap, known: DesignTokens): Unlisted[] {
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
