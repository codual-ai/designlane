import { describe, expect, it } from "vitest";
import { isNamedStyle } from "../../src/output/token-names.js";
import type { TypeStyle } from "../../src/scan/types.js";

const style = (name: string, kind: TypeStyle["kind"]): TypeStyle => ({
  name,
  kind,
  family: "System",
  weight: "regular",
  uses: 1,
});

describe("a named text style", () => {
  it("is the app's own or a platform style, not a platform style changed where it's used", () => {
    expect(isNamedStyle(style("Font.brandTitle", "app"))).toBe(true);
    expect(isNamedStyle(style("headline", "text-style"))).toBe(true);
    expect(isNamedStyle(style("title2", "text-style"))).toBe(true);
    // `.headline.weight(.bold)` at a call is a one-off of `.headline`, for drift to flag.
    expect(isNamedStyle(style("headline bold", "text-style"))).toBe(false);
    expect(isNamedStyle(style("System 15 semibold", "system"))).toBe(false);
  });
});
