/**
 * Following a name to the one place it's defined, in this file or the one it's imported from: a size written as a
 * name (`fontSize: fontScale.small`), and a family written as an owner's member (`fontFamily: fonts.bold`). Only
 * relative imports are followed.
 *
 * For example, `fonts.bold` imported with `import { fonts } from './fonts'` is read in `fonts.ts`. Imported
 * through a path alias (`@/theme`) or a package, it's left unread.
 */

import path from "node:path";
import { languageOf } from "../../edit/notation.js";
import { type Code, lineOf, namesOf } from "./check-places.js";
import { bracketsOpenAt, type Found } from "./code-text.js";
import { type Definition, definitionsAt } from "./read-definitions.js";
import { importedName, importsOf, memberString, onlyReadIn, readsOf } from "./read-js-owners.js";
import { memberAt } from "./read-js-source.js";

/** An Android module's folder, from one of its files: `core/ui` for `core/ui/src/main/res/values/dimens.xml`. */
export const moduleOf = (file: string) => /^(.*?)\/?src\/[^/]+\/res\//.exec(file)?.[1];

/** A family name declared where Designlane doesn't read its string. */
const UNREAD_FAMILY: { unread: true } = Object.freeze({ unread: true });

/** The string a family's owner's member is, where the owner is declared: an object literal at the top level of the
 * file (`const fonts = { bold: 'Lato' }`), or of the one it's imported from, read to the member, the owner declared
 * once and only read in each. */
export async function familyThroughName(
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

/** Where `written` (`fontScale.finePrint`) is defined with a value `read` reads, and only when that's one place:
 * in the file its owner is imported from (`import fontScale from './typography'`), or else in `file`, then in the
 * app's other files of its language. A name with owners counts only inside each of theirs, so neither
 * `lineHeightScale.finePrint` nor `dark.fontScale.finePrint` is taken for `light.fontScale.finePrint`. */
export async function definedOnce<T>(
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

/** Lets go of the names followed, the files' imports and words, and the app's files, once a map's been read. */
export function forgetFollowedNames(): void {
  familyNames.clear();
  importCountCache.clear();
  appFiles = undefined;
  fileWords.clear();
}
