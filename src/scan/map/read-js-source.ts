/**
 * JavaScript and TypeScript files as TypeScript's parser reads them: which parts of a file are types, regexes and
 * template literals rather than values, and an owner's member at a place (`fonts.bold`). Each file is parsed once
 * while a map is read, and one with syntax errors isn't read.
 *
 * For example, `spacing: [0, 4]` in `type Theme = { spacing: [0, 4] }` is a type, not a value, so it confirms
 * nothing. `const space = [0, 4]` is a value.
 */

import path from "node:path";
import ts from "typescript";
import type { Span } from "./code-text.js";

/** Whether `at` of the JavaScript or TypeScript `file` is outside its values: in a type (`type Theme = { spacing:
 * [0, 4] }`, an interface, an annotation) or a regex or template literal, as TypeScript itself parses the file. */
export function outsideValues(file: string, code: string, at: number): boolean {
  const spans = typeSpansOf(file, code);
  // The last type starting at or before `at`: types don't overlap, the outermost being kept.
  let [low, high] = [0, spans.length - 1];
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((spans[middle]?.[0] ?? 0) <= at) low = middle + 1;
    else high = middle - 1;
  }
  const span = spans[high];
  return span !== undefined && at < span[1];
}

/** Where a file's types and regex and template literals are, outermost only, in the order written: found once while
 * a map is read. */
function typeSpansOf(file: string, code: string): [number, number][] {
  const kind = SCRIPT_KINDS[path.extname(file).toLowerCase()] ?? ts.ScriptKind.TS;
  const byKind = typeSpanCache.get(code) ?? new Map<ts.ScriptKind, [number, number][]>();
  typeSpanCache.set(code, byKind);
  const known = byKind.get(kind);
  if (known) return known;
  const source = parsed(file, code, kind);
  // A file TypeScript can't parse (nested past its stack) is read as holding no values: none confirmed there.
  if (!source) {
    byKind.set(kind, [[0, code.length]]);
    return [[0, code.length]];
  }
  const spans: [number, number][] = [];
  // Without recursion, for an expression of thousands of terms (`1 + 1 + …`) is as deep as it's long.
  const stack: ts.Node[] = [source];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (node !== source && holdsNoValues(node)) spans.push([node.getStart(source), node.getEnd()]);
    else {
      const children: ts.Node[] = [];
      ts.forEachChild(node, (child) => {
        children.push(child);
      });
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i] as ts.Node);
    }
  }
  byKind.set(kind, spans);
  return spans;
}
const typeSpanCache = new Map<string, Map<ts.ScriptKind, [number, number][]>>();

/** The names a binding gives: `fonts`, or each in `{ fonts, sizes: [a] }`. */
export function bindingNames(binding: ts.BindingName): string[] {
  const names: string[] = [];
  const stack: ts.BindingName[] = [binding];
  for (let at = stack.pop(); at; at = stack.pop()) {
    if (ts.isIdentifier(at)) names.push(at.text);
    else for (const element of at.elements) if (!ts.isOmittedExpression(element)) stack.push(element.name);
  }
  return names;
}

/** The member a family is written as, from where it starts to where it ends, by its names as JavaScript reads them:
 * `['fonts', 'bold']` for `fonts.bold` or `fonts['bold']`, `'\u0061'` read as `a`. None for anything but an owner's
 * member read whole. */
export function memberAt(file: string, code: string, span: Span): string[] | undefined {
  const source = parsed(file, code, kindOf(file));
  // Among the members ending there, the one starting there: few end at one place, so few starts are found.
  const node =
    source &&
    membersOf(source)
      .get(span.end)
      ?.find((member) => member.getStart(source) === span.start);
  return node ? memberNames(node) : undefined;
}

/** A file's member reads (`fonts.bold`, `fonts['bold']`) by where each ends, found once. */
function membersOf(source: ts.SourceFile): Map<number, ts.Expression[]> {
  const known = memberSpans.get(source);
  if (known) return known;
  const members = new Map<number, ts.Expression[]>();
  const stack: ts.Node[] = [source];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const ending = members.get(node.getEnd());
      if (ending) ending.push(node);
      else members.set(node.getEnd(), [node]);
    }
    ts.forEachChild(node, (child) => {
      stack.push(child);
    });
  }
  memberSpans.set(source, members);
  return members;
}
const memberSpans = new WeakMap<ts.SourceFile, Map<number, ts.Expression[]>>();

/** An owner's member chain's names, outermost last, past what only types its parts: `(fonts).group['bold']!` is
 * `fonts`, `group`, `bold`. */
export function memberNames(node: ts.Expression): string[] | undefined {
  // From the outermost member in to the owner, in a loop: a chain may be thousands of members long.
  const names: string[] = [];
  for (let at: ts.Expression = node; ; ) {
    if (typesOnly(at)) at = at.expression;
    else if (ts.isIdentifier(at)) {
      names.push(at.text);
      return names.reverse();
    } else if (ts.isPropertyAccessExpression(at)) {
      names.push(at.name.text);
      at = at.expression;
    } else if (ts.isElementAccessExpression(at)) {
      const key = at.argumentExpression;
      if (ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) names.push(key.text);
      else if (ts.isNumericLiteral(key)) names.push(String(Number(key.text)));
      else return undefined;
      at = at.expression;
    } else return undefined;
  }
}

/** Whether a node only types or groups what it holds, its value that one's: `(…)`, `…!`, `… as T`, `… satisfies T`,
 * `<T>…`. */
export function typesOnly(
  node: ts.Node,
): node is
  | ts.ParenthesizedExpression
  | ts.NonNullExpression
  | ts.AsExpression
  | ts.SatisfiesExpression
  | ts.TypeAssertion {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node)
  );
}

/** How TypeScript parses a file, by its extension. */
export const kindOf = (file: string) => SCRIPT_KINDS[path.extname(file).toLowerCase()] ?? ts.ScriptKind.TS;

/** Whether TypeScript found syntax errors parsing a file: its parser keeps them on the file, though not in its
 * declared type. */
function hasSyntaxErrors(source: ts.SourceFile): boolean {
  const { parseDiagnostics } = source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] };
  return (parseDiagnostics?.length ?? 0) > 0;
}

/** A file as TypeScript parses it, or none if it can't: syntax nested so deep it runs out of stack. */
export function parsed(file: string, code: string, kind: ts.ScriptKind): ts.SourceFile | undefined {
  // Once per file and kind while a map is read.
  const byKind = sourceCache.get(code) ?? new Map<ts.ScriptKind, ts.SourceFile | undefined>();
  sourceCache.set(code, byKind);
  if (byKind.has(kind)) return byKind.get(kind);
  let source: ts.SourceFile | undefined;
  try {
    source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, kind);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  // A file it parses with errors (one the comment blanking damaged, `/[//]/`, or not TypeScript) isn't read as code.
  if (source && hasSyntaxErrors(source)) source = undefined;
  byKind.set(kind, source);
  return source;
}
const sourceCache = new Map<string, Map<ts.ScriptKind, ts.SourceFile | undefined>>();

/** Whether a node holds no values a map can name: a type, a regex or template literal, or JSX's text. */
const holdsNoValues = (node: ts.Node) =>
  ts.isTypeNode(node) ||
  ts.isInterfaceDeclaration(node) ||
  ts.isTypeAliasDeclaration(node) ||
  ts.isRegularExpressionLiteral(node) ||
  ts.isNoSubstitutionTemplateLiteral(node) ||
  ts.isTemplateExpression(node) ||
  ts.isJsxText(node) ||
  // A JSX attribute's string (`title="…"`), text however many lines it runs; not a string in code, which a value is.
  (ts.isJsxAttribute(node) && node.initializer !== undefined && ts.isStringLiteral(node.initializer));
/** How TypeScript parses a file, by its extension: a `.ts` file's `<T>(x: T) => x` isn't JSX. */
export const SCRIPT_KINDS: Record<string, ts.ScriptKind> = {
  ".ts": ts.ScriptKind.TS,
  ".mts": ts.ScriptKind.TS,
  ".cts": ts.ScriptKind.TS,
  ".tsx": ts.ScriptKind.TSX,
  ".js": ts.ScriptKind.JS,
  ".mjs": ts.ScriptKind.JS,
  ".cjs": ts.ScriptKind.JS,
  ".jsx": ts.ScriptKind.JSX,
};

/** Lets go of the files parsed and the types found in them, once a map's been read. */
export function forgetParsedFiles(): void {
  typeSpanCache.clear();
  sourceCache.clear();
}
