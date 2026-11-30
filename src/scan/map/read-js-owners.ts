/**
 * The string an owner's member is given, in a JavaScript or TypeScript object literal a file declares at its top level,
 * only where nothing in the file may change it: what a family written as a name (`fontFamily: fonts.bold`) is read
 * through.
 *
 * For example, `fonts.bold` is `'Lato'` in `const fonts = { bold: 'Lato' }`. It's unread when the file assigns to
 * `fonts`, passes it on, or declares it as something other than a literal (`getFonts()`, `flag ? { … } : {}`).
 */

import path from "node:path";
import ts from "typescript";
import type { Found } from "./code-text.js";
import { bindingNames, kindOf, memberNames, parsed, SCRIPT_KINDS, typesOnly } from "./read-js-source.js";

/** Where a JavaScript or TypeScript file imports a name from: its module, and the name exported there (`default` for
 * a default import). None for a name it doesn't import, or imports all of (`* as fonts`). */
export function importedName(
  file: string,
  code: string,
  name: string,
): { module: string; name: string } | undefined {
  const source = parsed(file, code, kindOf(file));
  return source ? factsOf(source).imports.get(name) : undefined;
}

/** What a JavaScript or TypeScript file imports: each name it imports by its module and export, and the modules it
 * imports whole (`* as fonts`). */
export function importsOf(
  file: string,
  code: string,
):
  | { named: Map<string, { module: string; name: string }>; whole: Set<string>; dynamic: boolean }
  | undefined {
  const source = parsed(file, code, kindOf(file));
  if (!source) return undefined;
  const { imports, whole, dynamic } = factsOf(source);
  return { named: imports, whole, dynamic };
}

/** Whether a JavaScript or TypeScript file binds `name` once and only reads its members: nothing binds the name again, assigns or changes
 * it or its members, deletes from it, calls its methods, spreads it, or hands it or a member on bare (`Object.assign(
 * fonts, …)`, `const other = fonts`). */
export function onlyReadIn(file: string, code: string, name: string): boolean {
  const source = parsed(file, code, kindOf(file));
  return source !== undefined && onlyRead(source, name);
}

function onlyRead(source: ts.SourceFile, name: string): boolean {
  const facts = factsOf(source);
  return facts.bindings.get(name) === 1 && !facts.touched.has(name);
}

/** What a file does with its names, found once: how often each is bound, which are touched otherwise than read as an
 * owner's member, and what it imports. */
function factsOf(source: ts.SourceFile): FileFacts {
  const known = facts.get(source);
  if (known) return known;
  const bindings = new Map<string, number>();
  const touched = new Set<string>();
  const reads = new Map<string, string[][]>();
  const imports = new Map<string, { module: string; name: string }>();
  const whole = new Set<string>();
  let dynamic = false;
  // Each node with whether it's in an assignment's target (`fonts.bold = …`, `for ([fonts.bold] of …)`).
  const stack: [ts.Node, boolean][] = [[source, false]];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const [node, inTarget] = next;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.importClause) {
      const module = node.moduleSpecifier.text;
      const clause = node.importClause;
      const importing = (local: string, name: string) => imports.set(local, { module, name });
      if (clause.name) importing(clause.name.text, "default");
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings))
        for (const element of clause.namedBindings.elements)
          importing(element.name.text, (element.propertyName ?? element.name).text);
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) whole.add(module);
    }
    // `import(…)`, `require(…)` and `import x = require(…)` take a module whole under any name: the one a literal
    // path names (`require('./logo.png')`), or, for a path worked out as it runs, any.
    const taken =
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        ? node.arguments[0]
        : ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
          ? node.moduleReference.expression
          : ts.isImportEqualsDeclaration(node)
            ? node.moduleReference
            : undefined;
    if (taken && (ts.isStringLiteral(taken) || ts.isNoSubstitutionTemplateLiteral(taken)))
      whole.add(taken.text);
    else if (taken) dynamic = true;
    // `require` named other than as a call's callee (`(require)(…)`, `const load = require`) may load anything.
    if (
      ts.isIdentifier(node) &&
      node.text === "require" &&
      !(ts.isCallExpression(node.parent) && node.parent.expression === node)
    )
      dynamic = true;
    if (ts.isIdentifier(node)) {
      const read = isBindingName(node) || !isReference(node) ? undefined : !inTarget && readAsMember(node);
      if (isBindingName(node)) bindings.set(node.text, (bindings.get(node.text) ?? 0) + 1);
      else if (read === false) touched.add(node.text);
      else if (read) {
        const paths = reads.get(node.text);
        if (paths) paths.push(read);
        else reads.set(node.text, [read]);
      }
    }
    // A type holds no code, but a class's `extends (…)` is code TypeScript also takes as a type.
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) continue;
    const target = (child: ts.Node) =>
      inTarget ||
      (ts.isBinaryExpression(node) &&
        node.left === child &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
      ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && node.initializer === child);
    ts.forEachChild(node, (child) => {
      stack.push([child, target(child)]);
    });
  }
  const found = { bindings, touched, reads, imports, whole, dynamic };
  facts.set(source, found);
  return found;
}
interface FileFacts {
  bindings: Map<string, number>;
  touched: Set<string>;
  /** Each owner's member paths read, for what they give: a nested object handed out may be changed. */
  reads: Map<string, string[][]>;
  imports: Map<string, { module: string; name: string }>;
  /** The modules imported whole (`* as fonts`, `require('./fonts')`). */
  whole: Set<string>;
  /** Whether it imports a module by a path worked out as it runs (`import(where)`), which may be any. */
  dynamic: boolean;
}
const facts = new WeakMap<ts.SourceFile, FileFacts>();

/** Whether an identifier is a name a declaration binds: a variable, a parameter, a function, a class, an import. */
function isBindingName(node: ts.Identifier): boolean {
  const parent = node.parent;
  return (
    ((ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isImportClause(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isNamespaceImport(parent) ||
      ts.isEnumDeclaration(parent)) &&
      parent.name === node) ||
    (ts.isShorthandPropertyAssignment(parent) && ts.isObjectBindingPattern(parent.parent))
  );
}

/** Whether an identifier refers to a name, rather than naming a member, a key, a label or an export. */
function isReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (
    (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) &&
    parent.name === node
  )
    return false;
  if (ts.isExportSpecifier(parent) || ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent))
    return false;
  if (ts.isJsxAttribute(parent) || ts.isPropertySignature(parent)) return false;
  return true;
}

/** The member path a reference is only read as (`fonts.bold` in a value: `bold`), or `false` when it's otherwise
 * used: changed, deleted, called, spread, or bare. Assignment targets are told apart as the file is walked. */
function readAsMember(node: ts.Identifier): string[] | false {
  let top: ts.Expression = node;
  for (;;) {
    const parent: ts.Node = top.parent;
    if (
      ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === top) ||
      typesOnly(parent)
    )
      top = parent;
    else break;
  }
  const path = memberNames(top);
  if (!path || path.length < 2) return false;
  const parent = top.parent;
  if (
    ts.isCallExpression(parent) ||
    ts.isNewExpression(parent) ||
    ts.isTaggedTemplateExpression(parent) ||
    ts.isSpreadElement(parent) ||
    ts.isSpreadAssignment(parent)
  )
    return false;
  if (
    ts.isDeleteExpression(parent) ||
    ts.isPrefixUnaryExpression(parent) ||
    ts.isPostfixUnaryExpression(parent)
  )
    return false;
  return path.slice(1);
}

/** A member's string in an object literal a file declares at its top level, by its names: `Lato` for
 * `['fonts', 'bold']` in `const fonts = { bold: 'Lato' }`, or `['default', 'bold']` in `export default { … }`. `unread`
 * when the file declares the owner but not as a literal Designlane reads to that string (`getFonts()`,
 * `flag ? { … } : {}`, a spread that may give the key); none when it doesn't declare the owner. */
export function memberString(
  file: string,
  code: string,
  members: string[],
  exported = false,
  /** Member paths read from the owner in the file importing it. */
  elsewhere: string[][] = NO_READS,
): Found<string> | "unread" | undefined {
  const kind = SCRIPT_KINDS[path.extname(file).toLowerCase()] ?? ts.ScriptKind.TS;
  const source = parsed(file, code, kind);
  if (!source) return "unread";
  const [owner = "", ...keys] = members;
  const top = topLevelOf(source);
  // Imported by name, it's the one exported as itself (`export const fonts = …`), not another under its name.
  if (exported && owner !== "default" && !top.exported.has(owner))
    return top.names.has(owner) ? "unread" : undefined;
  let node = top.names.get(owner);
  // `export default fonts`, the default being the top level's `fonts`.
  const local = node && node !== "unread" && ts.isIdentifier(node) ? node.text : owner;
  if (local !== owner) node = top.names.get(local) ?? "unread";
  if (node === undefined || node === "unread") return node;
  // Declared once and only read in its file: nothing there writes to it, hands it on or binds its name again, nor
  // reads out a nested object or array it holds (`const group = fonts.group`), which may be changed.
  if (local !== "default" && !onlyRead(source, local)) return "unread";
  if (escapes(node, factsOf(source).reads.get(local) ?? NO_READS, elsewhere)) return "unread";
  // An owner holding a function may change itself when called (`change() { this.regular = … }`).
  if (holdsFunction(node)) return "unread";
  for (const [i, key] of keys.entries()) {
    const value = ts.isObjectLiteralExpression(node) ? memberOf(node, key) : "unread";
    if (value === "unread") return "unread";
    node = unwrapped(value);
    if (i < keys.length - 1) continue;
    if (!ts.isStringLiteral(node) && !ts.isNoSubstitutionTemplateLiteral(node)) return "unread";
    const start = node.getStart(source) + 1;
    return { value: node.text, start, end: node.getEnd() - 1, kind: "literal" };
  }
  return "unread";
}

/** Whether any member path read from a literal, in its file or one importing it, gives a nested object or array it
 * holds, which may then be changed. Found once per literal and paths. */
function escapes(literal: ts.Expression, own: string[][], elsewhere: string[][]): boolean {
  return escapesBy(literal, own) || escapesBy(literal, elsewhere);
}

/** Whether any of one file's read paths gives a nested object or array of a literal, found once per literal and file. */
function escapesBy(literal: ts.Expression, reads: string[][]): boolean {
  const byReads = escapeCache.get(literal) ?? new WeakMap<string[][], boolean>();
  escapeCache.set(literal, byReads);
  const known = byReads.get(reads);
  if (known !== undefined) return known;
  const found = reads.some((read) => givesObject(literal, read));
  byReads.set(reads, found);
  return found;
}
const escapeCache = new WeakMap<ts.Expression, WeakMap<string[][], boolean>>();
/** No member paths read: one list, for the cache to know it. */
const NO_READS: string[][] = [];

/** Whether a literal holds a function anywhere in it: a method, a getter or setter, a function or an arrow. */
function holdsFunction(literal: ts.Expression): boolean {
  const known = functionCache.get(literal);
  if (known !== undefined) return known;
  let found = false;
  const stack: ts.Node[] = [literal];
  for (let node = stack.pop(); node && !found; node = stack.pop()) {
    if (ts.isFunctionLike(node)) found = true;
    else
      ts.forEachChild(node, (child) => {
        stack.push(child);
      });
  }
  functionCache.set(literal, found);
  return found;
}
const functionCache = new WeakMap<ts.Expression, boolean>();

/** Whether a member path read from a literal gives a nested object or array it holds. */
function givesObject(literal: ts.Expression, path: string[]): boolean {
  let node = literal;
  for (const key of path) {
    if (!ts.isObjectLiteralExpression(node)) return false;
    const value = memberOf(node, key);
    if (value === "unread") return false;
    node = unwrapped(value);
  }
  return ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node);
}

/** The member paths a file reads from a name it binds once: `['bold']` for `fonts.bold`. */
export function readsOf(file: string, code: string, name: string): string[][] {
  const source = parsed(file, code, kindOf(file));
  return source ? (factsOf(source).reads.get(name) ?? NO_READS) : NO_READS;
}

/** The value of an object literal's member of that key, when it's the one: written once, no spread or other member
 * beside it that may give the key (`...base`, `[key]: …`). Each object's members are found once. */
function memberOf(object: ts.ObjectLiteralExpression, key: string): ts.Expression | "unread" {
  let members = objectMembers.get(object);
  if (!members) {
    members = new Map();
    // When a spread or a computed key may give any key, none is surely the one written.
    const plain = object.properties.every((p) => ts.isPropertyAssignment(p) && keyName(p.name) !== undefined);
    for (const property of object.properties) {
      const name = ts.isPropertyAssignment(property) ? keyName(property.name) : undefined;
      if (name === undefined || !ts.isPropertyAssignment(property)) continue;
      members.set(name, !plain || members.has(name) ? "unread" : property.initializer);
    }
    objectMembers.set(object, members);
  }
  return members.get(key) ?? "unread";
}
const objectMembers = new WeakMap<ts.ObjectLiteralExpression, Map<string, ts.Expression | "unread">>();

/** A property's key as JavaScript reads it: `bold`, `'bold'`, `1.0` as `1`; none for a computed one, nor for
 * `__proto__`, which sets the prototype rather than a member. */
function keyName(name: ts.PropertyName): string | undefined {
  if ((ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === "__proto__") return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  if (ts.isNumericLiteral(name)) return String(Number(name.text));
  return undefined;
}

/** An expression without what only types it: `{ … } as const`, `({ … })`, `{ … } satisfies Theme`. */
function unwrapped(node: ts.Expression): ts.Expression {
  let at = node;
  while (typesOnly(at)) at = at.expression;
  return at;
}

/** What a file declares at its top level, each found once: the value of `const fonts = …` by name, and `default`'s
 * of `export default …`, `unread` for a name declared twice or written to anywhere after (`fonts.bold = …`,
 * `Object.assign(fonts, …)`); and the names it exports as themselves (`export const fonts`), not another's under
 * them (`export { actual as fonts }`). */
function topLevelOf(source: ts.SourceFile): TopLevel {
  const known = topLevels.get(source);
  if (known) return known;
  const names = new Map<string, ts.Expression | "unread">();
  const exported = new Set<string>();
  const exportedAgain = new Set<string>();
  const declare = (name: string, value: ts.Expression | undefined) =>
    names.set(name, names.has(name) || !value ? "unread" : unwrapped(value));
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      const exports = statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
      for (const d of statement.declarationList.declarations)
        if (ts.isIdentifier(d.name)) {
          declare(d.name.text, d.initializer);
          if (exports) exported.add(d.name.text);
        } else for (const name of bindingNames(d.name)) names.set(name, "unread");
    } else if (ts.isExportAssignment(statement)) declare("default", statement.expression);
    else if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    )
      for (const specifier of statement.exportClause.elements) {
        // `export { actual as fonts }` gives `fonts` another's value, and `actual` a second name it may be changed by.
        if (specifier.propertyName) {
          exported.delete(specifier.name.text);
          names.set(specifier.name.text, "unread");
        }
        exportedAgain.add((specifier.propertyName ?? specifier.name).text);
      }
    if (ts.isExportAssignment(statement)) {
      const value = unwrapped(statement.expression);
      if (ts.isIdentifier(value)) exportedAgain.add(value.text);
    }
  }
  // Exported under a second name, it may be changed by that one.
  for (const local of exportedAgain) if (exported.has(local)) names.set(local, "unread");
  const top = { names, exported };
  topLevels.set(source, top);
  return top;
}
/** A file's top-level declarations by name, and the names it exports as themselves. */
interface TopLevel {
  names: Map<string, ts.Expression | "unread">;
  exported: Set<string>;
}
const topLevels = new WeakMap<ts.SourceFile, TopLevel>();
