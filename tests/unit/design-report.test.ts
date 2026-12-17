import { describe, expect, it } from "vitest";
import { readDesignReport, scanRepo } from "../../src/index.js";
import { swift } from "../helpers/catalog.js";
import { tempDir } from "../helpers/temp.js";

describe("readDesignReport", () => {
  it("gives a program the components and drift that catalog.html and drift.md show", async () => {
    const scan = await scanRepo(
      await tempDir({
        "App/Theme.swift": swift("enum Theme {", '  static let brand = Color(hex: "#3366E6")', "}"),
        "App/Badge.swift": swift("struct Badge: View { var body: some View { Text(t) } }"),
        "App/Home.swift": swift(
          "struct Home: View { var body: some View { NavigationStack { VStack {",
          "  Badge()",
          '  Text(a).foregroundStyle(Color(hex: "#3366e6"))',
          "  Text(b).cornerRadius(11)",
          "  Text(c).cornerRadius(12).cornerRadius(12).cornerRadius(12)",
          "}.navigationTitle(t) } } }",
        ),
      }),
    );
    const { components, drift } = await readDesignReport(scan);
    expect(components.find((component) => component.name === "Badge")).toMatchObject({
      kind: "component",
      uses: 1,
    });
    expect(drift.colors).toEqual([
      {
        framework: "swiftui",
        value: "#3366e6",
        token: { key: "brand", reference: "Theme.brand" },
        uses: [{ file: "App/Home.swift", line: 4 }],
      },
    ]);
    expect(drift.scale).toEqual([
      {
        framework: "swiftui",
        kind: "radius",
        value: 11,
        nearest: 12,
        nearestUses: 3,
        uses: [{ file: "App/Home.swift", line: 5 }],
      },
    ]);
  });
});
