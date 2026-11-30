/**
 * The number a definition's value is, written whole, for a spacing or a corner radius, or the one a label is given
 * inside it.
 *
 * For example, `16.dp`, `12` and `cornerRadius: 10` in `FrameConfig(width: 20, cornerRadius: 10)` are numbers.
 * `base + 4` isn't: a number in a sum isn't the value.
 */

import {
  closeOf,
  type Found,
  goesOn,
  openBrackets,
  type Span,
  stringEnd,
  trimmed,
  valueAfter,
} from "./code-text.js";

/** A size as code writes one whole: `16`, `16.0`, `16f`, `16.dp`, `16dp`, `16pt`, `16px`, `17.sp`. */
const NUMBER = /^(\d+(?:\.\d+)?)(?:\.(?:dp|sp)|dp|sp|pt|px|[fF])?$/;

/** The number a value is, written whole, or the one its `label` is given inside it (`cornerRadius: 10` in
 * `FrameConfig(width: 20, cornerRadius: 10)`, `paddingVertical: 8` in `{ paddingVertical: 8 }`). */
export function numberValue(
  code: string,
  span: Span,
  label?: string,
  single = true,
): Found<number> | undefined {
  const value = code.slice(span.start, span.end);
  const whole = NUMBER.exec(value) ?? undefined;
  const sized = whole ? undefined : sizeArgument(code, span);
  if (sized) return numberValue(code, sized);
  if (whole) return { value: Number(whole[1]), ...span, kind: value === whole[1] ? "literal" : "expression" };
  const inner = label
    ? labelled(code, span, new RegExp(`(?<![\\w$.])${escaped(label)}\\s*[:=]\\s*`, "g"))
    : [];
  const only = single ? /^\{\s*[\w$]+\s*:\s*/.exec(value) : null;
  if (only) {
    const one = valueAfter(code, span.start + only[0].length);
    if (one && /^\s*,?\s*\}$/.test(code.slice(one.end, span.end))) inner.push(one);
  }
  for (const s of inner) {
    const n = NUMBER.exec(code.slice(s.start, s.end));
    if (n) return numberValue(code, s);
  }
  return undefined;
}

/** Calls whose one argument is a size: `RoundedCornerShape(12.dp)`, `RoundedCornerShape(size = 12.dp)`,
 * `RoundedRectangle(cornerRadius: 8)`, `PaddingValues(vertical = 24.dp)`. */
const SIZE_CALL =
  /^(?:RoundedCornerShape|RoundedRectangle|CornerSize|PaddingValues|BorderRadius\.circular|Radius\.circular)\(/;

/** The one argument of a size-holding call, without its label, when it's written whole there. */
function sizeArgument(code: string, span: Span): Span | undefined {
  const value = code.slice(span.start, span.end);
  const call = SIZE_CALL.exec(value);
  if (!call || closeOf(value) !== value.length - 1) return undefined;
  const argument = valueAfter(code, span.start + call[0].length);
  // One argument: it ends where the call does.
  if (!argument || argument.end !== trimmed(code, span.start, span.end - 1).end) return undefined;
  const label = /^[A-Za-z_]\w*\s*[:=]\s*/.exec(code.slice(argument.start, argument.end));
  return label ? { start: argument.start + label[0].length, end: argument.end } : argument;
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Each value given a label inside `span`, the label matched by `pattern` ending where its value starts. */
export function labelled(code: string, span: Span, pattern: RegExp): Span[] {
  const matches = [...code.slice(span.start, span.end).matchAll(pattern)];
  const opens = openBrackets(
    code,
    matches.map((m) => span.start + (m.index ?? 0)),
    span.start,
  );
  const all = matches.flatMap((m, i) => {
    const value = valueAfter(code, span.start + (m.index ?? 0) + m[0].length);
    return value ? [{ ...value, open: opens[i] ?? [] }] : [];
  });
  // Its own, not a nested object's or call's: `{ nested: { fontSize: 12 }, fontSize: 24 }` gives 24. With none of
  // its own, the one a call it's built with gives, through calls only: `Wrapper(TextStyle(fontSize = 16.sp))`.
  const own = all.filter((s) => s.open.length <= 1);
  const [only] = all;
  const throughCalls = all.length === 1 && only?.open.every((at) => code[at] === "(");
  return (own.length > 0 ? own : throughCalls && only ? [only] : []).map(({ start, end }) => ({
    start,
    end,
  }));
}

/** The `index`th element of the array literal at `span` (`[0, 2, 4, 8]`), where it's written. */
export function arrayElement(code: string, span: Span, index: number): Span | undefined {
  if (code[span.start] !== "[" || code[span.end - 1] !== "]") return undefined;
  // Nor one the next line goes on from (`[0, 4]` then `[1]`): the value isn't the array.
  if (goesOn(code, span.end)) return undefined;
  const elements: Span[] = [];
  let depth = 0;
  let from = span.start + 1;
  for (let i = span.start + 1; i < span.end - 1; i++) {
    const c = code[i];
    // A `/` may open a regex, and a template may nest another, whose commas aren't the array's: which element is
    // which can't be told.
    if (c === "/" || c === "`") return undefined;
    if (c === '"' || c === "'") i = stringEnd(code, i) - 1;
    else if (c === "(" || c === "[" || c === "{") depth++;
    // The array's own bracket closing before the value's end (`[0, 4][1]`): the value isn't the array.
    else if ((c === ")" || c === "]" || c === "}") && --depth < 0) return undefined;
    else if (c === "," && depth === 0) {
      elements.push(trimmed(code, from, i));
      from = i + 1;
    }
  }
  const last = trimmed(code, from, span.end - 1);
  if (last.end > last.start) elements.push(last);
  // A spread before it (`[...base, 4]`) moves it by however many the spread gives.
  const spread = elements.slice(0, index + 1).some((e) => code.startsWith("...", e.start));
  return spread ? undefined : elements[index];
}
