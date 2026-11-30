/**
 * Checking a map's colors: each one's value read where the map says, following a color written as another's name
 * (`primary = Purple40`) to the color it names, among Designlane's own and the map's confirmed ones.
 *
 * For example, `primary` at `primary = Purple40` is confirmed as Purple40's value, when that's the value the map
 * gives. A map giving another value is left out as `other-value`.
 */

import { type Color, showColor } from "../../edit/color-value.js";
import { colorOf } from "../../frameworks/css-color.js";
import { withOpacityRounded } from "../../frameworks/swiftui-colors.js";
import type { ValueLocation } from "../types.js";
import {
  definitionAt,
  type Failure,
  locationOf,
  nameOf,
  type Read,
  spanOf,
  type Texts,
} from "./check-places.js";
import { colorValue, type FoundColor, holdsColor } from "./read-colors.js";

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
export class Names {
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
export function assetPlace(file: string): { name: string; folders: string[] } | undefined {
  const path = file.split("/");
  const catalog = path.findLastIndex((part) => part.endsWith(".xcassets"));
  const colorset = path.at(-2);
  if (catalog < 0 || path.at(-1) !== "Contents.json" || !colorset?.endsWith(".colorset")) return undefined;
  return { name: colorset.slice(0, -".colorset".length), folders: path.slice(catalog + 1, -2) };
}

/** The keys an asset is found by: its symbol's name, and its symbol's whole path in its catalog. */
export const assetKeys = (place: { name: string; folders: string[] }) => [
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

export async function colorAt(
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
