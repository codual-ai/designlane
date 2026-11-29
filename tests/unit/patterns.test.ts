/**
 * Pattern cases: a folder of code and what `designlane doctor --screen` should print for it, in `expected.txt`.
 * Each case in `tests/fixtures/patterns/<framework>/` must read as it says; each in `needs-fix/<framework>/` is a
 * known bug, which reads differently until someone fixes it. `pnpm pattern <folder>` writes a case's
 * `expected.txt` from what Designlane prints today; see CONTRIBUTING.md.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { run } from "../../src/cli/run.js";
import { LayoutIssuesSchema } from "../../src/read/index.js";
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
  shown,
  WRITE,
  writing,
} from "../helpers/cases.js";
import { caseOfIssue, IMPORT_NEEDED } from "../helpers/issue-case.js";

const ROOT = path.join(process.cwd(), "tests", "fixtures", "patterns");

/** What `pnpm pattern --issue` asks for: a case of the issue it saved to this file, as `{ number, body }`. */
const ISSUE = process.env.DESIGNLANE_PATTERN_ISSUE;
/** A case made from an issue is named for it, so whoever fixes it can say which issue the fix closes. */
const FROM_ISSUE = /^issue-(\d+)$/;

/** The first line of `designlane doctor --screen`'s output: the view's name, and the file and line it's declared on. */
const HEADING = /^(\S+) \([^,]+, (.+):\d+\)/;

/** What `designlane doctor` prints for the case's view: the one `expected.txt`'s first line names, by name and file,
 * else the case's only one. */
async function doctorOf(c: Case, expected: string | undefined): Promise<string> {
  const app = await appOf(c);
  const doctor = async (...args: string[]) => {
    const out: string[] = [];
    const error: string[] = [];
    const code = await run(["doctor", app, ...args], {
      out: (t) => out.push(t),
      error: (t) => error.push(t),
    });
    if (code !== 0) throw new Error(`designlane doctor ${args.join(" ")} failed: ${error.join("\n")}`);
    return out.join("\n");
  };
  const views = z.array(LayoutIssuesSchema).parse(JSON.parse(await doctor("--json")));
  const heading = expected === undefined ? undefined : HEADING.exec(expected);
  const meant = heading ? views.filter((v) => v.screen.endsWith(`:${heading[2]}#${heading[1]}`)) : views;
  const [view, ...others] = meant;
  if (!view || others.length > 0)
    throw new Error(
      heading
        ? `the case should declare ${heading[1]} once, in ${heading[2]}; it declares it ${meant.length} times there`
        : `the case should declare one screen or component; it has ${views.length}`,
    );
  const output = `${await doctor("--screen", view.screen)}\n`;
  // A case whose code Designlane can't read at all checks nothing else, unless that's what it's about.
  if (output.includes(UNREADABLE) && !expected?.includes(UNREADABLE))
    throw new Error(`Designlane can't read the case's code, so it checks nothing: fix the code\n${output}`);
  return output;
}

/** What doctor says of a view it can't read. */
const UNREADABLE = "Can't be read";

describe("pattern cases", () => {
  const all = casesIn(ROOT);
  it("has cases, each with its expected output, and writes only one that's there", () => {
    if (WRITE && WRITE !== "all") {
      const target = path.resolve(WRITE);
      expect(
        all.filter((c) => same(c.dir, target)),
        `no case folder at ${WRITE}`,
      ).toHaveLength(1);
    }
    expect(all.length).toBeGreaterThan(0);
    if (!WRITE)
      for (const c of all)
        expect(read(path.join(c.dir, EXPECTED)), `${c.dir} has no ${EXPECTED}`).toBeDefined();
  });

  for (const c of all) {
    const label = `${c.needsFix ? `${NEEDS_FIX}/` : ""}${c.framework}/${c.name}`;
    it(label, async () => {
      const file = path.join(c.dir, EXPECTED);
      const expected = read(file);
      if (writing(c)) {
        writeFileSync(file, await doctorOf(c, expected));
        return;
      }
      if (WRITE || expected === undefined) return;
      const actual = normal(await doctorOf(c, expected));
      if (!c.needsFix) {
        expect(actual).toBe(normal(expected));
        return;
      }
      // A known bug: it reads differently until it's fixed, and once it reads as expected, it moves out.
      if (actual === normal(expected)) {
        throw new Error(fixedMessage(label, ROOT, c, FROM_ISSUE.exec(c.name)?.[1]));
      }
    });
  }

  it.runIf(ISSUE)("makes a case of an issue", async () => {
    const { number, body } = z
      .object({ number: z.number(), body: z.string() })
      .parse(JSON.parse(readFileSync(ISSUE!, "utf8")));
    const { framework, file, code } = caseOfIssue(body);
    const name = `issue-${number}`;
    const dir = path.join(ROOT, NEEDS_FIX, framework, name);
    const existing = [dir, path.join(ROOT, framework, name)].find((each) => existsSync(each));
    if (existing) throw new Error(`There's a case of issue #${number} already: ${shown(existing)}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, file), code);
    try {
      writeFileSync(
        path.join(dir, EXPECTED),
        await doctorOf({ dir, framework, needsFix: true, name }, undefined),
      );
    } catch (e) {
      throw new Error(
        `${(e as Error).message}\nThe issue's code is in ${shown(path.join(dir, file))}. Fix it there (it may need ` +
          `${IMPORT_NEEDED[framework]}), then run pnpm pattern ${shown(dir)}`,
      );
    }
  });
});
