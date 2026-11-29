/**
 * Case folders: a few files of code and what Designlane should say of them, in `expected.txt`. Each case in
 * `<root>/<framework>/` must read as it says; each in `<root>/needs-fix/<framework>/` is a known bug, which reads
 * differently until someone fixes it. `pnpm pattern <folder>` writes a case's `expected.txt` from what Designlane says
 * today; see CONTRIBUTING.md.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { FRAMEWORKS, type Framework } from "./issue-case.js";
import { tempDir } from "./temp.js";

export const NEEDS_FIX = "needs-fix";
export const EXPECTED = "expected.txt";

/** What `pnpm pattern` asks for: write the expected output of this case folder, or of every passing case. */
export const WRITE = process.env.DESIGNLANE_PATTERN_WRITE;

export interface Case {
  dir: string;
  framework: Framework;
  needsFix: boolean;
  name: string;
}

/** Every case folder under `root`, passing ones and those that need a fix. */
export function casesIn(root: string): Case[] {
  const out: Case[] = [];
  // A framework with no cases has no folder; any other error reading them fails the run, so no case goes unchecked.
  const folders = (dir: string) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    return names.filter((f) => statSync(path.join(dir, f)).isDirectory());
  };
  for (const needsFix of [false, true])
    for (const framework of FRAMEWORKS) {
      const base = needsFix ? path.join(root, NEEDS_FIX, framework) : path.join(root, framework);
      for (const name of folders(base)) out.push({ dir: path.join(base, name), framework, needsFix, name });
    }
  return out;
}

/** The case's code, copied to an app folder of its own, leaving out the files named: a React Native case gets the
 * `package.json` that says what it is, unless it has one. */
export async function appOf(c: Case, leaveOut: string[] = [EXPECTED]): Promise<string> {
  const files: Record<string, string> = {};
  const copy = (dir: string, rel = "") => {
    for (const f of readdirSync(dir)) {
      const full = path.join(dir, f);
      const name = rel ? `${rel}/${f}` : f;
      if (statSync(full).isDirectory()) copy(full, name);
      else if (!leaveOut.includes(name)) files[name] = readFileSync(full, "utf8");
    }
  };
  copy(c.dir);
  if (c.framework === "react-native" && !files["package.json"])
    files["package.json"] = '{ "dependencies": { "react-native": "0.76.0" } }';
  return tempDir(files);
}

/** Which case `pnpm pattern` asks to be written, if it's this one or every passing one. */
export function writing(c: Case): boolean {
  if (WRITE === "all") return !c.needsFix;
  return WRITE !== undefined && same(path.resolve(WRITE), c.dir);
}

/** A folder as the person running the tests would type it. */
export const shown = (folder: string) => path.relative(process.cwd(), folder);

/** Whether two folders are one: Windows ignores case in paths. */
export const same = (a: string, b: string) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

export const read = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

/** Line endings and trailing spaces aside: a case reads the same on Windows. */
export const normal = (text: string) =>
  text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .trim();

/** What a known bug's case says once it reads as its `expected.txt` says: it's fixed, and moves out. */
export function fixedMessage(label: string, root: string, c: Case, issue?: string): string {
  return (
    `${label} now reads as its ${EXPECTED} says: the bug is fixed. Move the folder to ${shown(path.join(root, c.framework))}/` +
    (issue ? `, and put "Fixes #${issue}" in the pull request.` : ".")
  );
}
