import { it } from "vitest";

/** What every speed test's name starts with, so `pnpm test` can run them apart (see package.json). */
export const SPEED = "speed:";

type Body<A extends unknown[] = []> = (...args: A) => void | Promise<void>;

/** A slow run is tried once more before it fails: a shared CI machine (Windows' most) can be slow for a moment, but
 * code that's really slow is slow both times. */
const RETRIES = 1;

/** A test that the code stays fast on hostile input. Speed tests run after the rest, one file at a time, so a busy
 * machine running other tests beside them can't make them fail. */
export const speedIt = Object.assign(
  (name: string, fn: Body, timeout?: number) =>
    it(`${SPEED} ${name}`, { retry: RETRIES, ...(timeout !== undefined && { timeout }) }, fn),
  {
    each:
      <T extends unknown[]>(cases: readonly T[]) =>
      (name: string, fn: Body<T>, timeout?: number) =>
        it.each(cases)(`${SPEED} ${name}`, { retry: RETRIES, ...(timeout !== undefined && { timeout }) }, fn),
  },
);
