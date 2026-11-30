/**
 * Checking a map's spacing and corner radii: the number written where the map says must be the one it gives.
 *
 * For example, `spacing.md` with 16 is confirmed at `md: 16`. At `md: 4 * BASE`, it's left out as `no-number`.
 */

import type { ValueLocation } from "../types.js";
import { bracketKey, definitionAt, locationOf, nameOf, type Read, type Texts } from "./check-places.js";
import { arrayElement, numberValue } from "./read-numbers.js";

export async function numberAt(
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
