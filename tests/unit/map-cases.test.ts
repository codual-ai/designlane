/**
 * Map cases: a folder of code, a coding agent's map of it in `map.json`, and which of the map's entries Designlane
 * should confirm, in `expected.txt`. A case keeps a rule from finding fewer real tokens, or from confirming a wrong
 * one; one in `needs-fix/` is a real token Designlane refuses today. `pnpm pattern <folder>` writes a case's
 * `expected.txt` from what Designlane says today; see CONTRIBUTING.md.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { applyMap } from "../../src/scan/agent-map.js";
import { scanRepo } from "../../src/scan/index.js";
import { AgentMapSchema } from "../../src/scan/map/schema.js";
import type { TypeStyle } from "../../src/scan/types.js";
import {
  appOf,
  type Case,
  casesIn,
  EXPECTED,
  fixedMessage,
  NEEDS_FIX,
  normal,
  read,
  same,
  WRITE,
  writing,
} from "../helpers/cases.js";
import { IMPORT_NEEDED } from "../helpers/issue-case.js";

const ROOT = path.join(process.cwd(), "tests", "fixtures", "maps");
const MAP = "map.json";

/** A case's map: the shape `designlane prompt` asks for, without its version, and nothing else, so an entry
 * malformed by mistake fails the case rather than reading as a refusal. */
const CaseMapSchema = AgentMapSchema.omit({ version: true }).strict();
type CaseMap = z.infer<typeof CaseMapSchema>;

/** The map's token sections whose entries are named by their reference alone. Components aren't tokens: the catalog
 * checks them, so a case doesn't give any. */
const SECTIONS = ["colors", "textStyles", "spacing", "radii"] as const;

interface Entry {
  /** The entry as `expected.txt` names it: `textStyles.title`, `themes.Sepia.surface`. */
  name: string;
  /** The entry as Designlane names one it refuses: `title`, `Sepia: surface`. */
  reference: string;
}

/** Each of the map's entries, in the map's order. */
function entriesOf(map: CaseMap): Entry[] {
  const entries: Entry[] = [];
  for (const section of SECTIONS)
    for (const reference of Object.keys(map[section]))
      entries.push({ name: `${section}.${reference}`, reference });
  for (const [theme, colors] of Object.entries(map.themes))
    for (const reference of Object.keys(colors))
      entries.push({ name: `themes.${theme}.${reference}`, reference: `${theme}: ${reference}` });
  return entries;
}

/** The parts of a map's text style Designlane confirmed the style without, because it couldn't read them where the
 * map says. */
function leftOut(given: CaseMap["textStyles"][string], kept: TypeStyle): string[] {
  const dropped: string[] = [];
  if (given.family !== undefined && kept.inherits?.includes("family")) dropped.push("family");
  if (given.size !== undefined && kept.size === undefined) dropped.push("size");
  if (given.weight !== undefined && kept.inherits?.includes("weight")) dropped.push("weight");
  return dropped;
}

/** What Designlane says of each of the case's map entries: `confirmed`, or `refused` and why, one a line. */
async function verdictsOf(c: Case): Promise<string> {
  const map = CaseMapSchema.parse(JSON.parse(readFileSync(path.join(c.dir, MAP), "utf8")));
  if (Object.keys(map.components).length > 0)
    throw new Error(`a map case checks tokens: take the components out of ${MAP}`);
  const entries = entriesOf(map);
  const references = entries.map((e) => e.reference);
  const repeated = references.find((r, i) => references.indexOf(r) !== i);
  if (repeated) throw new Error(`the map names ${repeated} twice: give each entry a name of its own`);
  if (entries.length === 0) throw new Error(`${MAP} has no entries`);
  const scan = await scanRepo(await appOf(c, [EXPECTED, MAP]));
  if (scan.frameworks.length !== 1)
    throw new Error(
      `Designlane reads no ${c.framework} app in the case: a file of it needs ${IMPORT_NEEDED[c.framework]}`,
    );
  const reading = await applyMap(scan, { version: 1, ...map });
  // A case's every entry is in the map's shape, so a refusal is Designlane's reading, not a malformed fixture.
  const invalid = reading.unconfirmed.find((u) => u.kind === "invalid-entry");
  if (invalid) throw new Error(`${MAP}'s ${invalid.reference} ${invalid.why}`);
  const refused = new Map(reading.unconfirmed.map((u) => [u.reference, u.kind]));
  // Each refusal is one of the map's entries, so none goes unshown.
  const unmatched = [...refused.keys()].filter((r) => !references.includes(r));
  if (unmatched.length > 0) throw new Error(`refusals of no entry the case names: ${unmatched.join(", ")}`);
  // And each entry not refused is one Designlane counts as confirmed, not one it dropped.
  if (reading.confirmed !== entries.length - refused.size)
    throw new Error(
      `Designlane confirmed ${reading.confirmed} of the ${entries.length - refused.size} entries it didn't refuse`,
    );
  const styles = reading.scan.frameworks[0]?.tokens.typeStyles ?? [];
  const lines = entries.map((e) => {
    const kind = refused.get(e.reference);
    if (kind) return `refused    ${e.name} (${kind})`;
    const style = e.name.startsWith("textStyles.") && styles.find((s) => s.reference === e.reference);
    const given = map.textStyles[e.reference];
    const left = style && given ? leftOut(given, style) : [];
    return `confirmed  ${e.name}${left.length > 0 ? ` (${left.join(" and ")} left out)` : ""}`;
  });
  return `${lines.join("\n")}\n`;
}

describe("map cases", () => {
  const all = casesIn(ROOT);
  it("has cases, each with its map and expected verdicts, and writes only one that's there", () => {
    if (WRITE && WRITE !== "all") {
      const target = path.resolve(WRITE);
      expect(
        all.filter((c) => same(c.dir, target)),
        `no case folder at ${WRITE}`,
      ).toHaveLength(1);
    }
    expect(all.length).toBeGreaterThan(0);
    for (const c of all) {
      expect(read(path.join(c.dir, MAP)), `${c.dir} has no ${MAP}`).toBeDefined();
      if (!WRITE) expect(read(path.join(c.dir, EXPECTED)), `${c.dir} has no ${EXPECTED}`).toBeDefined();
    }
  });

  for (const c of all) {
    const label = `${c.needsFix ? `${NEEDS_FIX}/` : ""}${c.framework}/${c.name}`;
    it(label, async () => {
      const file = path.join(c.dir, EXPECTED);
      if (writing(c)) {
        writeFileSync(file, await verdictsOf(c));
        return;
      }
      const expected = read(file);
      if (WRITE || expected === undefined) return;
      const actual = normal(await verdictsOf(c));
      if (!c.needsFix) {
        expect(actual).toBe(normal(expected));
        return;
      }
      // A known bug: it reads differently until it's fixed, and once it reads as expected, it moves out.
      if (actual === normal(expected)) throw new Error(fixedMessage(label, ROOT, c));
    });
  }
});
