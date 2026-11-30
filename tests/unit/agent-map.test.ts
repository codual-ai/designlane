import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { applyMap } from "../../src/scan/agent-map.js";
import { scanRepo } from "../../src/scan/index.js";
import { isMap } from "../../src/scan/map/schema.js";
import type { ValueLocation } from "../../src/scan/types.js";
import { speedIt } from "../helpers/speed.js";
import { tempDir } from "../helpers/temp.js";

/** The map read against an app of `files`. */
async function read(files: Record<string, string>, map: object) {
  const scan = await scanRepo(await tempDir(files));
  const reading = await applyMap(scan, { version: 1, ...map });
  const tokens = reading.scan.frameworks[0]?.tokens;
  /** The text a location covers, in the app's file. */
  const at = (l: ValueLocation | undefined) => l && files[l.file]?.slice(l.start, l.end);
  return { reading, tokens, at };
}

const SWIFT_THEME = [
  "import SwiftUI",
  "enum Theme {",
  "  static let surface = Color(red: 1, green: 1, blue: 1)",
  "  static let surfaceDark = Color(hex: 0x121212)",
  '  static let accent = Color("#3366CC")',
  "  static let body = Font.custom(",
  '    "Inter-SemiBold",',
  "    size: 17",
  "  ).weight(.semibold)",
  "  static let md: CGFloat = 16",
  "  static let card: CGFloat = 12",
  "}",
  'struct S: View { var body: some View { Text("a").foregroundStyle(Theme.surface).padding(Theme.md) } }',
].join("\n");

describe("agent map: checked where it says each value is written", () => {
  it("reads SwiftUI colors, a text style over several lines, and scales at their lines, each with where", async () => {
    const { reading, tokens, at } = await read(
      { "App/Theme.swift": SWIFT_THEME },
      {
        colors: {
          "Theme.surface": {
            light: { value: "#ffffff", at: "App/Theme.swift:3" },
            dark: { value: "#121212", at: "App/Theme.swift:4" },
          },
          "Theme.accent": { light: { value: "#3366cc", at: "App/Theme.swift:5" } },
        },
        textStyles: {
          "Theme.body": { family: "Inter", size: 17, weight: "semibold", at: "App/Theme.swift:6" },
        },
        spacing: { "Theme.md": { value: 16, at: "App/Theme.swift:10" } },
        radii: { "Theme.card": { value: 12, at: "App/Theme.swift:11" } },
      },
    );
    expect(reading.unconfirmed).toEqual([]);
    expect(reading.confirmed).toBe(5);
    const surface = tokens?.colors.find((c) => c.reference === "Theme.surface");
    expect(surface).toMatchObject({
      light: "#ffffff",
      dark: "#121212",
      kind: "code",
      source: "App/Theme.swift",
    });
    expect(at(surface?.locations?.light)).toBe("Color(red: 1, green: 1, blue: 1)");
    expect(at(surface?.locations?.dark)).toBe("Color(hex: 0x121212)");
    const body = tokens?.typeStyles.find((s) => s.reference === "Theme.body");
    expect(body).toMatchObject({ family: "Inter", size: 17, weight: "semibold" });
    expect(at(body?.locations?.fontSize)).toBe("17");
    expect(at(body?.locations?.fontFamily)).toBe("Inter-SemiBold");
    expect(body?.locations?.fontFamily?.kind).toBe("family-name");
    expect(at(body?.locations?.fontWeight)).toBe(".semibold");
    expect(tokens?.scales?.spacing.map((s) => [s.reference, s.value])).toEqual([["Theme.md", 16]]);
    expect(at(tokens?.scales?.radii[0]?.location)).toBe("12");
  });

  it("reads Compose's hex colors, a TextStyle, and dp values", async () => {
    const files = {
      "app/src/main/java/a/Theme.kt": [
        "import androidx.compose.runtime.Composable",
        "val Primary = Color(0xFF6650A4)",
        "val Body = TextStyle(",
        "  fontFamily = Inter,",
        "  fontSize = 16.sp,",
        "  fontWeight = FontWeight.Medium,",
        ")",
        "val Medium = 16.dp",
      ].join("\n"),
      "app/src/main/java/a/S.kt":
        'import androidx.compose.runtime.Composable\n@Composable fun S() { Text("a", color = Primary) }',
    };
    const { reading, tokens, at } = await read(files, {
      colors: { Primary: { light: { value: "#6650a4", at: "app/src/main/java/a/Theme.kt:2" } } },
      textStyles: { Body: { size: 16, weight: "medium", at: "app/src/main/java/a/Theme.kt:3" } },
      spacing: { Medium: { value: 16, at: "app/src/main/java/a/Theme.kt:8" } },
    });
    expect(reading.unconfirmed).toEqual([]);
    expect(at(tokens?.colors.find((c) => c.reference === "Primary")?.locations?.light)).toBe(
      "Color(0xFF6650A4)",
    );
    expect(at(tokens?.typeStyles.find((s) => s.reference === "Body")?.locations?.fontSize)).toBe("16.sp");
    expect(at(tokens?.scales?.spacing[0]?.location)).toBe("16.dp");
  });

  it("reads React Native's theme object, resource XML, and an asset catalog's color", async () => {
    const files = {
      "package.json": '{ "dependencies": { "react-native": "0.76.0" } }',
      "src/theme.ts": [
        "export const colors = {",
        "  primary: '#3366ff',",
        "  muted: 'rgb(153, 153, 153)',",
        "  subtle: 'hsl(0, 0%, 60%)',",
        "};",
      ].join("\n"),
      "src/S.tsx": 'import { View } from "react-native";\nexport function S() { return <View />; }',
    };
    const { reading, tokens, at } = await read(files, {
      colors: {
        "colors.primary": { light: { value: "#3366ff", at: "src/theme.ts:2" } },
        "colors.muted": { light: { value: "#999999", at: "src/theme.ts:3" } },
        "colors.subtle": { light: { value: "#999999", at: "src/theme.ts:4" } },
      },
    });
    expect(reading.unconfirmed).toEqual([]);
    expect(at(tokens?.colors.find((c) => c.reference === "colors.primary")?.locations?.light)).toBe(
      "#3366ff",
    );
    expect(at(tokens?.colors.find((c) => c.reference === "colors.muted")?.locations?.light)).toBe(
      "rgb(153, 153, 153)",
    );
    expect(at(tokens?.colors.find((c) => c.reference === "colors.subtle")?.locations?.light)).toBe(
      "hsl(0, 0%, 60%)",
    );
    const android = await read(
      {
        "app/src/main/res/values/colors.xml":
          '<resources>\n  <color name="accent">#FF3366CC</color>\n</resources>',
        "app/src/main/java/a/S.kt":
          'import androidx.compose.runtime.Composable\n@Composable fun S() { Text("a", color = colorResource(R.color.accent)) }',
      },
      {
        colors: {
          "R.color.accent": { light: { value: "#3366cc", at: "app/src/main/res/values/colors.xml:2" } },
        },
      },
    );
    expect(android.reading.unconfirmed).toEqual([]);
    expect(android.at(android.tokens?.colors[0]?.locations?.light)).toBe("#FF3366CC");
    const asset = await read(
      {
        "App/Assets.xcassets/Brand.colorset/Contents.json": JSON.stringify(
          {
            colors: [
              {
                idiom: "universal",
                color: {
                  "color-space": "srgb",
                  components: { red: "0x33", green: "0x66", blue: "0xCC", alpha: "1.000" },
                },
              },
            ],
          },
          null,
          2,
        ),
        "App/S.swift": 'import SwiftUI\nstruct S: View { var body: some View { Color("Brand") } }',
      },
      {
        colors: {
          'Color("Brand")': {
            light: { value: "#3366cc", at: "App/Assets.xcassets/Brand.colorset/Contents.json:3" },
          },
        },
      },
    );
    expect(asset.reading.unconfirmed).toEqual([]);
    expect(asset.tokens?.colors[0]).toMatchObject({ kind: "asset", light: "#3366cc" });
    expect(asset.tokens?.colors[0]?.locations?.light?.kind).toBe("components");
  });

  it("leaves out what the code doesn't bear out where the map says, and says why", async () => {
    const { reading, tokens } = await read(
      { "App/Theme.swift": SWIFT_THEME, "Other.swift": "let x = Color(hex: 0xFFFFFF)" },
      {
        colors: {
          "Theme.surface": { light: { value: "#000000", at: "App/Theme.swift:3" } },
          "Theme.accent": { light: { value: "#3366cc", at: "App/Theme.swift:99" } },
          "Theme.gone": { light: { value: "#ffffff", at: "App/Missing.swift:1" } },
          "Theme.outside": { light: { value: "#ffffff", at: "../outside.swift:1" } },
          "Theme.word": { light: { value: "blue-ish", at: "App/Theme.swift:3" } },
          "Theme.spacer": { light: { value: "#ffffff", at: "App/Theme.swift:10" } },
        },
        textStyles: { "Theme.body": { family: "Roboto", size: 17, at: "App/Theme.swift:6" } },
        spacing: { "Theme.md": { value: 8, at: "App/Theme.swift:10" } },
      },
    );
    expect(reading.confirmed).toBe(0);
    expect(reading.unconfirmed.map((u) => [u.reference, u.why])).toEqual([
      ["Theme.surface", "the code there writes #ffffff, not #000000"],
      ["Theme.accent", "the file has no line 99"],
      ["Theme.gone", "the file isn't in the app's folder"],
      ["Theme.outside", "the file isn't in the app's folder"],
      ["Theme.word", "blue-ish isn't a color"],
      ["Theme.spacer", "no spacer is defined there"],
      ["Theme.body", "its family there is Inter-SemiBold, not Roboto"],
      ["Theme.md", "the code there writes 16, not 8"],
    ]);
    expect(reading.unconfirmed.map((u) => u.kind)).toEqual([
      "other-value",
      "no-line",
      "outside-app",
      "outside-app",
      "invalid-value",
      "no-definition",
      "other-value",
      "other-value",
    ]);
    expect(tokens?.colors.filter((c) => c.kind !== "inline")).toEqual([]);
  });
});

describe("agent map: colors written through names, and what's written as no name", () => {
  it("reads a color written as another's name where that one's value is, through each name, in any order", async () => {
    const files = {
      "app/src/main/java/a/Theme.kt": [
        "import androidx.compose.runtime.Composable",
        "private val Light = lightColorScheme(",
        "  primary = Purple40,",
        "  surface = Color.White,",
        "  secondary = Purple40,",
        ")",
        "val Purple40 = Color(0xFF6650A4)",
        '@Composable fun S() { Text("a", color = Purple40) }',
      ].join("\n"),
    };
    const { reading, tokens, at } = await read(files, {
      colors: {
        "MaterialTheme.colorScheme.primary": {
          light: { value: "#6650a4", at: "app/src/main/java/a/Theme.kt:3" },
        },
        "MaterialTheme.colorScheme.surface": {
          light: { value: "#ffffff", at: "app/src/main/java/a/Theme.kt:4" },
        },
        // The name it's written as holds another value: not this one.
        "MaterialTheme.colorScheme.secondary": {
          light: { value: "#112233", at: "app/src/main/java/a/Theme.kt:5" },
        },
        Purple40: { light: { value: "#6650a4", at: "app/src/main/java/a/Theme.kt:7" } },
      },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["MaterialTheme.colorScheme.secondary"]);
    const primary = tokens?.colors.find((c) => c.reference === "MaterialTheme.colorScheme.primary")?.locations
      ?.light;
    expect(at(primary)).toBe("Color(0xFF6650A4)");
    expect(primary?.via?.map((v) => at({ ...v, kind: "literal" }))).toEqual(["Purple40"]);
    expect(
      at(tokens?.colors.find((c) => c.reference === "MaterialTheme.colorScheme.surface")?.locations?.light),
    ).toBe("Color.White");
  });

  it("reads SwiftUI's .white and .black, a CSS color's name, and no name it doesn't bear out", async () => {
    const swift = await read(
      {
        "App/Theme.swift": [
          "import SwiftUI",
          "struct Set { var background: Color = .white",
          "  var label: Color = .black",
          "  var tint: Color = .red }",
          'struct S: View { var body: some View { Text("a") } }',
        ].join("\n"),
      },
      {
        colors: {
          "Set.background": { light: { value: "#ffffff", at: "App/Theme.swift:2" } },
          "Set.label": { light: { value: "#000000", at: "App/Theme.swift:3" } },
          "Set.tint": { light: { value: "#ff0000", at: "App/Theme.swift:4" } },
        },
      },
    );
    expect(swift.reading.unconfirmed.map((u) => u.reference)).toEqual(["Set.tint"]);
    const rn = await read(
      {
        "package.json": '{ "dependencies": { "react-native": "0.76.0" } }',
        "src/theme.ts": "export const colors = { card: 'white' };",
        "src/S.tsx": 'import { View } from "react-native";\nexport function S() { return <View />; }',
      },
      { colors: { "colors.card": { light: { value: "#ffffff", at: "src/theme.ts:1" } } } },
    );
    expect(rn.reading.unconfirmed).toEqual([]);
    expect(rn.at(rn.tokens?.colors.find((c) => c.reference === "colors.card")?.locations?.light)).toBe(
      "white",
    );
  });

  it("reads the platform font and a regular weight as nothing written, and checks a weight that is", async () => {
    const { reading, tokens } = await read(
      {
        "App/Font.swift": [
          "import SwiftUI",
          "extension Font {",
          "  static let body = Font.system(size: 17)",
          "  static let title = Font.system(size: 28)",
          "}",
          'struct S: View { var body: some View { Text("a").font(.body) } }',
        ].join("\n"),
      },
      {
        textStyles: {
          "Font.body": { family: "system", size: 17, weight: "regular", at: "App/Font.swift:3" },
          "Font.title": { family: "system", size: 28, weight: "bold", at: "App/Font.swift:4" },
        },
      },
    );
    expect(reading.unconfirmed.map((u) => [u.reference, u.why])).toEqual([
      ["Font.title", "the weight bold isn't written there"],
    ]);
    expect(tokens?.typeStyles.find((s) => s.reference === "Font.body")).toMatchObject({
      family: "System",
      size: 17,
    });
  });
});

describe("agent map: what leads", () => {
  it("puts the map's tokens of a kind in place of Designlane's, keeps values written without a name, and leaves a kind the map doesn't give", async () => {
    const files = {
      "App/Theme.swift": [
        "import SwiftUI",
        "extension Color {",
        "  static let brand = Color(red: 0.2, green: 0.4, blue: 0.8)",
        "  static let noise = Color(red: 0.9, green: 0.1, blue: 0.1)",
        "}",
        'struct S: View { var body: some View { Text("a").foregroundStyle(Color.brand).background(Color.noise).foregroundColor(Color(hex: 0xABCDEF)).font(.system(size: 13)) } }',
      ].join("\n"),
    };
    const before = (await scanRepo(await tempDir(files))).frameworks[0]?.tokens;
    expect(before?.colors.map((c) => c.reference)).toContain("Color.noise");
    const { tokens } = await read(files, {
      colors: { "Color.brand": { light: { value: "#3366cc", at: "App/Theme.swift:3" } } },
    });
    const named = tokens?.colors.filter((c) => c.kind !== "inline").map((c) => c.reference);
    expect(named).toEqual(["Color.brand"]);
    expect(tokens?.colors.filter((c) => c.kind === "inline").length).toBe(
      before?.colors.filter((c) => c.kind === "inline").length,
    );
    expect(tokens?.typeStyles).toEqual(before?.typeStyles);
  });

  it("reads the themes beside the default one", async () => {
    const { tokens, reading } = await read(
      {
        "App/Theme.swift": [
          "import SwiftUI",
          "enum Light { static let surface = Color(hex: 0xFFFFFF) }",
          "enum Sepia { static let surface = Color(hex: 0xF4ECD8) }",
        ].join("\n"),
      },
      {
        colors: { "theme.surface": { light: { value: "#ffffff", at: "App/Theme.swift:2" } } },
        themes: { Sepia: { "theme.surface": { light: { value: "#f4ecd8", at: "App/Theme.swift:3" } } } },
      },
    );
    expect(reading.unconfirmed).toEqual([]);
    expect(tokens?.themes?.map((t) => [t.name, t.colors.map((c) => c.light)])).toEqual([
      ["Sepia", ["#f4ecd8"]],
    ]);
  });

  it("tells a map from the first agent file, refuses a map that isn't one, and an entry that isn't one", async () => {
    expect(isMap({ version: 1, colors: {} })).toBe(true);
    expect(isMap({ colors: {} })).toBe(false);
    const scan = await scanRepo(await tempDir({ "App/Theme.swift": SWIFT_THEME }));
    const entry = await applyMap(scan, {
      version: 1,
      colors: { a: { light: { value: "#fff", at: "nowhere" } } },
    });
    expect(entry.unconfirmed.map((u) => [u.kind, /file:line/.test(u.why)])).toEqual([
      ["invalid-entry", true],
    ]);
    await expect(applyMap(scan, { version: 2 })).rejects.toThrow(/expected shape/);
  });
});

describe("designlane --from-agent with a map", () => {
  async function fromAgent(colors: Record<string, object>, ...flags: string[]) {
    const { run } = await import("../../src/cli/run.js");
    const root = await tempDir({
      "App/Theme.swift": SWIFT_THEME,
      "designlane/agent.json": JSON.stringify({ version: 1, colors }),
    });
    const out: string[] = [];
    const error: string[] = [];
    const code = await run([root, "--from-agent", `${root}/designlane/agent.json`, ...flags], {
      out: (t) => out.push(t),
      error: (t) => error.push(t),
    });
    return { root, code, out, error };
  }

  it("says how many it confirmed, a line for each kind of reason the rest were left out, and writes every one", async () => {
    const { root, code, out, error } = await fromAgent({
      "Theme.gone": { light: { value: "#000000", at: "App/Theme.swift:99" } },
      "Theme.surface": { light: { value: "#ffffff", at: "App/Theme.swift:3" } },
      "Theme.accent": { light: { value: "#000000", at: "App/Theme.swift:5" } },
      "Theme.accent2": { light: { value: "#000000", at: "App/Theme.swift:5" } },
    });
    expect(code).toBe(0);
    expect(out[0]).toMatch(/^Confirmed 1 entry of .*agent\.json where it says they're written$/);
    expect(error).toEqual(
      expect.arrayContaining([
        "designlane: left out 3 entries the code doesn't bear out:",
        "  2  the code there gives another value, like Theme.accent (App/Theme.swift:5): the code there writes #3366cc, not #000000",
        "  1  the file has no such line, like Theme.gone (App/Theme.swift:99): the file has no line 99",
      ]),
    );
    // The most common reason first.
    expect(error.filter((l) => l.startsWith("  ")).map((l) => l.trim()[0])).toEqual(["2", "1"]);
    expect(error.at(-2)).toMatch(
      /^designlane: every entry left out, with where and why: .*designlane[\\/]agent-check\.json$/,
    );
    // The one token of the theme the map gives no entry for.
    expect(error.at(-1)).toMatch(
      /^designlane: 1 token Designlane read isn't in the map, for the agent to look at: .*agent-check\.json$/,
    );
    const check = JSON.parse(await readFile(`${root}/designlane/agent-check.json`, "utf8"));
    expect(check.confirmed).toBe(1);
    expect(check.unconfirmed.map((u: { reference: string; kind: string }) => [u.reference, u.kind])).toEqual([
      ["Theme.gone", "no-line"],
      ["Theme.accent", "other-value"],
      ["Theme.accent2", "other-value"],
    ]);
  });

  it("keeps the lines few however many are left out, and writes no file with --no-write", async () => {
    const colors = Object.fromEntries(
      Array.from({ length: 3000 }, (_, i) => [
        `Theme.c${i}`,
        { light: { value: "#000000", at: "App/Theme.swift:99" } },
      ]),
    );
    const { root, error } = await fromAgent(colors, "--no-write");
    expect(error.filter((l) => l.startsWith("  "))).toHaveLength(1);
    expect(error).toContain(
      "designlane: left out 3,000 entries the code doesn't bear out:".replace("3,000", "3000"),
    );
    await expect(readFile(`${root}/designlane/agent-check.json`, "utf8")).rejects.toThrow();
  });

  it("says nothing of entries left out when none is, and writes the file empty", async () => {
    const { root, error } = await fromAgent({
      "Theme.surface": { light: { value: "#ffffff", at: "App/Theme.swift:3" } },
    });
    expect(error.filter((l) => l.includes("left out"))).toEqual([]);
    const check = JSON.parse(await readFile(`${root}/designlane/agent-check.json`, "utf8"));
    expect(check).toMatchObject({ confirmed: 1, unconfirmed: [] });
    expect(check.unlisted.map((u: { reference: string }) => u.reference)).not.toContain("Theme.surface");
  });

  it("lists every kind of reason with words of its own", async () => {
    const { UNCONFIRMED_KINDS } = await import("../../src/scan/map/schema.js");
    const words = Object.values(UNCONFIRMED_KINDS);
    expect(new Set(words).size).toBe(words.length);
  });
});

/** An app of one file of `lines`, in SwiftUI, Compose or React Native, and the place of its line `n`. */
const APPS = {
  swift: {
    file: "App/Theme.swift",
    files: (lines: string[]) => ({
      "App/Theme.swift": [
        "import SwiftUI",
        ...lines,
        'struct S: View { var body: some View { Text("a") } }',
      ].join("\n"),
    }),
  },
  kotlin: {
    file: "app/src/main/java/a/Theme.kt",
    files: (lines: string[]) => ({
      "app/src/main/java/a/Theme.kt": [
        "import androidx.compose.runtime.Composable",
        ...lines,
        '@Composable fun S() { Text("a") }',
      ].join("\n"),
    }),
  },
  js: {
    file: "src/theme.ts",
    files: (lines: string[]) => ({
      "package.json": '{ "dependencies": { "react-native": "0.76.0" } }',
      "src/theme.ts": ["// theme", ...lines].join("\n"),
      "src/S.tsx": 'import { View } from "react-native";\nexport function S() { return <View />; }',
    }),
  },
};

/** What's left out of a map whose entries are each at a line of `lines` (counting from 1). */
async function leftOut(app: keyof typeof APPS, lines: string[], map: Record<string, Record<string, object>>) {
  const { file, files } = APPS[app];
  const placed = JSON.parse(JSON.stringify(map).replace(/"@(\d+)"/g, (_, n) => `"${file}:${Number(n) + 1}"`));
  const { reading } = await read(files(lines), placed);
  return reading.unconfirmed.map((u) => u.reference).sort();
}

const color = (value: string, line: number) => ({ light: { value, at: `@${line}` } });

describe("agent map: only a definition's own value, read whole, confirms it", () => {
  it("doesn't read a comment, or a neighbor's value on the same line", async () => {
    expect(
      await leftOut("swift", ["let x = Color.black // #ffffff", "let a = Color.black; let b = Color.white"], {
        colors: {
          x: color("#ffffff", 1),
          a: color("#ffffff", 2),
          b: color("#ffffff", 2),
          c: color("#000000", 2),
        },
      }),
    ).toEqual(["a", "c", "x"]);
    const xml = await read(
      {
        "app/src/main/res/values/colors.xml":
          '<resources>\n  <!-- <color name="accent">#FFFFFFFF</color> -->\n  <color name="muted">#FF999999</color>\n</resources>',
        "app/src/main/java/a/S.kt":
          'import androidx.compose.runtime.Composable\n@Composable fun S() { Text("a", color = colorResource(R.color.accent)) }',
      },
      {
        colors: {
          "colorResource(R.color.accent)": {
            light: { value: "#ffffff", at: "app/src/main/res/values/colors.xml:2" },
          },
        },
      },
    );
    expect(xml.reading.unconfirmed.map((u) => u.why)).toEqual(["no accent is defined there"]);
    // A quote or bracket in a comment opens nothing: the line's own value is read.
    expect(
      await leftOut(
        "kotlin",
        [
          "// Don`t touch (",
          "/* old (",
          " */",
          "val Primary = Color(0xFF111111)",
          "val Other = Color(0xFF6650A4)",
        ],
        {
          colors: { Primary: color("#6650a4", 4), Other: color("#6650a4", 5) },
        },
      ),
    ).toEqual(["Primary"]);
  });

  it("reads no value at a line that opens a type, and none of a sum, a negative number or an argument", async () => {
    expect(
      await leftOut(
        "swift",
        [
          "enum Theme {",
          "  static let md: CGFloat = 16 // was 8",
          "  static let lg: CGFloat = 8 * 2",
          "  static let inset: CGFloat = -8",
          "  static let pad = Spacer(minLength: 8)",
          "}",
        ],
        {
          spacing: {
            "Theme.xs": { value: 16, at: "@1" },
            "Theme.md": { value: 8, at: "@2" },
            "Theme.lg": { value: 8, at: "@3" },
            "Theme.inset": { value: 8, at: "@4" },
            "Theme.pad": { value: 8, at: "@5" },
          },
          radii: { "Theme.card": { value: 16, at: "@2" } },
        },
      ),
    ).toEqual(["Theme.card", "Theme.inset", "Theme.lg", "Theme.md", "Theme.pad", "Theme.xs"]);
  });

  it("reads a color whole: not one faded after, made by another call, or of another opacity", async () => {
    expect(
      await leftOut(
        "swift",
        [
          "let faded = Color.white.opacity(0.5)",
          "let gone = Color(red: 1, green: 1, blue: 1).opacity(0)",
          "let point = Point(1, 1, 1)",
          "let font = Font.system(size: 17, weight: .black)",
          "let white = Color.white",
        ],
        {
          colors: {
            faded: color("#ffffff", 1),
            gone: color("#ffffff", 2),
            point: color("#ffffff", 3),
            font: color("#000000", 4),
            white: color("#ffffff", 5),
          },
        },
      ),
    ).toEqual(["faded", "font", "gone", "point"]);
    expect(
      await leftOut("js", ["export const clear = '#ffffff00';", "export const card = '#ffffff';"], {
        colors: { clear: color("#ffffff", 1), card: color("#ffffff00", 2) },
      }),
    ).toEqual(["card", "clear"]);
  });

  it("reads a light and a dark color given together each as itself", async () => {
    expect(
      await leftOut("swift", ["let card = Color(light: .white, dark: Color(hex: 0x121212))"], {
        colors: {
          card: { light: { value: "#121212", at: "@1" }, dark: { value: "#121212", at: "@1" } },
        },
      }),
    ).toEqual(["card"]);
    expect(
      await leftOut("swift", ["let card = Color(light: .white, dark: Color(hex: 0x121212))"], {
        colors: { card: { light: { value: "#ffffff", at: "@1" }, dark: { value: "#121212", at: "@1" } } },
      }),
    ).toEqual([]);
  });

  it("reads through a name only the color it names, as light or dark, and none it can't tell", async () => {
    expect(
      await leftOut(
        "swift",
        [
          "let brand = Color(light: Color(hex: 0x3366CC), dark: Color(hex: 0x99BBFF))",
          "let onCard = brand",
          "let onSheet = brand",
          'let label = Text("brand")',
        ],
        {
          colors: {
            brand: { light: { value: "#3366cc", at: "@1" }, dark: { value: "#99bbff", at: "@1" } },
            onCard: { light: { value: "#99bbff", at: "@2" } },
            onSheet: { light: { value: "#3366cc", at: "@3" }, dark: { value: "#99bbff", at: "@3" } },
            label: color("#3366cc", 4),
          },
        },
      ),
    ).toEqual(["label", "onCard"]);
    expect(
      await leftOut(
        "kotlin",
        [
          "object Light { val accent = Color.White }",
          "object Dark { val accent = Color.Black }",
          "val primary = Light.accent",
          "val other = Other.accent",
          "val bare = accent",
        ],
        {
          colors: {
            "Light.accent": color("#ffffff", 1),
            "Dark.accent": color("#000000", 2),
            primary: color("#000000", 3),
            other: color("#ffffff", 4),
            bare: color("#ffffff", 5),
          },
        },
      ),
    ).toEqual(["bare", "other", "primary"]);
  });

  describe("a palette enum's colors, and a color given for each appearance on lines of their own", () => {
    const lines = [
      "enum CoreColor: Int {",
      "  case red_300 = 0xF59F95",
      "  case red_800 = 0x73140D",
      "}",
      "let pressed = SemanticColor(",
      '  "danger/pressed",',
      "  lightMode: .red_800,",
      "  darkMode: .red_300",
      ")",
    ];
    const palette = { "CoreColor.red_300": color("#f59f95", 2), "CoreColor.red_800": color("#73140d", 3) };

    it("reads an enum case's hex number, and each appearance's argument through the name it gives", async () => {
      const { reading, tokens, at } = await read(APPS.swift.files(lines), {
        colors: {
          "CoreColor.red_300": { light: { value: "#f59f95", at: "App/Theme.swift:3" } },
          "CoreColor.red_800": { light: { value: "#73140d", at: "App/Theme.swift:4" } },
          pressed: {
            light: { value: "#73140d", at: "App/Theme.swift:8" },
            dark: { value: "#f59f95", at: "App/Theme.swift:9" },
          },
        },
      });
      expect(reading.unconfirmed).toEqual([]);
      const pressed = tokens?.colors.find((c) => c.reference === "pressed")?.locations;
      expect(at(pressed?.light)).toBe("0x73140D");
      expect(pressed?.light?.via?.map((v) => at({ ...v, kind: "literal" }))).toEqual([".red_800"]);
      expect(at(pressed?.dark)).toBe("0xF59F95");
    });

    it("reads no appearance's argument beside an opacity, nor one labeled for the other appearance", async () => {
      const faded = [...lines.slice(0, 7), "  lightModeAlpha: 0.5,", ...lines.slice(7)];
      expect(await leftOut("swift", faded, { colors: { ...palette, pressed: color("#73140d", 7) } })).toEqual(
        ["pressed"],
      );
      expect(await leftOut("swift", lines, { colors: { ...palette, pressed: color("#f59f95", 8) } })).toEqual(
        ["pressed"],
      );
    });
    it("reads no argument of a call with another call after it", async () => {
      const lines = ["let pressed = Color(", "  light: .white,", "  dark: .black", ").opacity(0.5)"];
      expect(await leftOut("swift", lines, { colors: { pressed: color("#ffffff", 2) } })).toEqual([
        "pressed",
      ]);
    });

    it("reads no argument of a call inside the value", async () => {
      const lines = [
        "let pressed = choose(",
        "  fallback: Color(light: .white, dark: .black),",
        "  actual: .black",
        ")",
      ];
      expect(await leftOut("swift", lines, { colors: { pressed: color("#ffffff", 2) } })).toEqual([
        "pressed",
      ]);
    });

    it("takes a light argument read alone as no dark color, through any names", async () => {
      const lines = [
        "let pressed = Color(",
        "  light: .white,",
        "  dark: .black",
        ")",
        "let alias = pressed",
        "let alias2 = alias",
      ];
      const both = (line: number) => ({
        light: { value: "#ffffff", at: `@${line}` },
        dark: { value: "#ffffff", at: `@${line}` },
      });
      const pressed = color("#ffffff", 2);
      expect(await leftOut("swift", lines, { colors: { pressed, alias: both(5) } })).toEqual(["alias"]);
      expect(
        await leftOut("swift", lines, { colors: { pressed, alias: color("#ffffff", 5), alias2: both(6) } }),
      ).toEqual(["alias2"]);
    });

    it("still reads a string enum's color", async () => {
      const lines = ["enum Palette: String {", '  case red = "#73140D"', "}"];
      expect(await leftOut("swift", lines, { colors: { "Palette.red": color("#73140d", 2) } })).toEqual([]);
    });
  });

  describe("a Swift color written as another's name with opacity after it", () => {
    const GREY = "enum Palette { static let grey = Color(hex: 0xAFAFBA) }";
    const grey = { "Palette.grey": color("#afafba", 1) };

    it("is that color at the opacity the call gives it", async () => {
      const lines = [GREY, "let layer = Palette.grey.withAlphaComponent(0.6)"];
      expect(await leftOut("swift", lines, { colors: { ...grey, layer: color("#afafba99", 2) } })).toEqual(
        [],
      );
      expect(await leftOut("swift", lines, { colors: { ...grey, layer: color("#afafba", 2) } })).toEqual([
        "layer",
      ]);
    });

    it("multiplies the opacity with .opacity, and sets it with .withAlphaComponent", async () => {
      const lines = [
        GREY,
        "let faint = Palette.grey.opacity(0.5).opacity(0.5)",
        "let reset = Palette.grey.opacity(0.5).withAlphaComponent(0.6)",
      ];
      const colors = { ...grey, faint: color("#afafba40", 2), reset: color("#afafba99", 3) };
      expect(await leftOut("swift", lines, { colors })).toEqual([]);
    });

    it("takes an opacity that isn't a whole byte rounded either way, and no other", async () => {
      const lines = [GREY, "let layer = Palette.grey.withAlphaComponent(0.7)"];
      // 0.7 is 178.5 of 255.
      for (const value of ["#afafbab2", "#afafbab3"])
        expect(await leftOut("swift", lines, { colors: { ...grey, layer: color(value, 2) } })).toEqual([]);
      for (const value of ["#afafbab4", "#000000b3"])
        expect(await leftOut("swift", lines, { colors: { ...grey, layer: color(value, 2) } })).toEqual([
          "layer",
        ]);
    });

    it("keeps its own rounding of the opacity, and a name built on it starts from that", async () => {
      const lines = [
        GREY,
        "let layer = Palette.grey.withAlphaComponent(0.7)",
        "let card = layer.opacity(0.5)",
      ];
      const { tokens, reading } = await read(APPS.swift.files(lines), {
        colors: {
          "Palette.grey": { light: { value: "#afafba", at: "App/Theme.swift:2" } },
          layer: { light: { value: "#afafbab2", at: "App/Theme.swift:3" } },
          // Half of layer's own b3, 179 of 255: 89.5, written 59 or 5a.
          card: { light: { value: "#afafba5a", at: "App/Theme.swift:4" } },
        },
      });
      expect(tokens?.colors.find((c) => c.reference === "layer")?.light).toBe("#afafbab3");
      expect(reading.unconfirmed).toEqual([]);
    });

    it("takes a whole byte only as itself, whatever noise the arithmetic leaves", async () => {
      // 0.8 × 0.75 is 0.6, exactly 153 of 255.
      const lines = [GREY, "let even = Palette.grey.opacity(0.8).opacity(0.75)"];
      expect(await leftOut("swift", lines, { colors: { ...grey, even: color("#afafba99", 2) } })).toEqual([]);
      expect(await leftOut("swift", lines, { colors: { ...grey, even: color("#afafba9a", 2) } })).toEqual([
        "even",
      ]);
    });

    it("takes either rounding through a name built on it", async () => {
      const lines = [GREY, "let layer = Palette.grey.withAlphaComponent(0.7)", "let card = layer"];
      const colors = { ...grey, layer: color("#afafbab2", 2), card: color("#afafbab2", 3) };
      expect(await leftOut("swift", lines, { colors })).toEqual([]);
    });

    it("reads the opacity on the next line", async () => {
      const lines = [GREY, "let layer = Palette.grey", "  .opacity(0.5)"];
      expect(await leftOut("swift", lines, { colors: { ...grey, layer: color("#afafba80", 2) } })).toEqual(
        [],
      );
    });

    it("isn't read with another call after the opacity", async () => {
      const lines = [GREY, "let darker = Palette.grey.opacity(0.5).darker()"];
      expect(await leftOut("swift", lines, { colors: { ...grey, darker: color("#afafba80", 2) } })).toEqual([
        "darker",
      ]);
    });
  });

  it("keeps the name and its opacity whole as the way to the color", async () => {
    const lines = [
      "enum Palette { static let grey = Color(hex: 0xAFAFBA) }",
      "let layer = Palette.grey.opacity(0.5)",
    ];
    const { tokens, at } = await read(APPS.swift.files(lines), {
      colors: {
        "Palette.grey": { light: { value: "#afafba", at: "App/Theme.swift:2" } },
        layer: { light: { value: "#afafba80", at: "App/Theme.swift:3" } },
      },
    });
    const layer = tokens?.colors.find((c) => c.reference === "layer")?.locations?.light;
    expect(at(layer)).toBe("Color(hex: 0xAFAFBA)");
    expect(layer?.via?.map((v) => at({ ...v, kind: "literal" }))).toEqual(["Palette.grey.opacity(0.5)"]);
  });

  it("reads a theme's color through the theme's own", async () => {
    const { reading, tokens } = await read(
      APPS.kotlin.files(["val accent = Color.Black", "val primary = accent"]),
      {
        themes: {
          Dark: {
            accent: { light: { value: "#000000", at: `${APPS.kotlin.file}:2` } },
            primary: { light: { value: "#000000", at: `${APPS.kotlin.file}:3` } },
          },
        },
      },
    );
    expect(reading.unconfirmed).toEqual([]);
    expect(tokens?.themes?.[0]?.colors.map((c) => c.reference)).toEqual(["accent", "primary"]);
  });

  it("reads a style's size, family and weight each by its own label, and the platform's font as none", async () => {
    const style = (family: string | undefined, size: number, weight: string, line: number) => ({
      ...(family && { family }),
      size,
      weight,
      at: `@${line}`,
    });
    expect(
      await leftOut(
        "swift",
        [
          'let a = Text("Interest rates").font(.system(size: 17))',
          'let b = Font.custom("Winter", size: 17)',
          'let c = Font.custom("Roboto", size: 17)',
          "let d = Font.system(size: 17, weight: .bold)",
          'let e = Text("a").font(.system(size: 17)).foregroundColor(.black)',
          "let f = Font.system(size: 17).padding(Spacing.medium)",
          "let g = Font.system(size: 17)",
          'let h = Font.custom("Inter-SemiBold", size: 17)',
        ],
        {
          textStyles: {
            a: style("Inter", 17, "regular", 1),
            b: style("Inter", 17, "regular", 2),
            c: style("system", 17, "regular", 3),
            d: style("system", 17, "regular", 4),
            e: style("system", 17, "black", 5),
            f: style("system", 17, "medium", 6),
            g: style("system", 17, "regular", 7),
            h: style("Inter", 17, "regular", 8),
          },
        },
      ),
    ).toEqual(["a", "b", "c", "d", "e", "f", "h"]);
    expect(
      await leftOut(
        "js",
        [
          "export const t = { fontSize: 12, lineHeight: 20 };",
          "export const u = { fontSize: 700, fontWeight: '400' };",
        ],
        {
          textStyles: { t: { size: 20, at: "@1" }, u: { size: 700, weight: "bold", at: "@2" } },
        },
      ),
    ).toEqual(["t", "u"]);
  });

  it("reads an asset catalog's color only at an entry or object holding one", async () => {
    const contents = JSON.stringify(
      {
        colors: [
          {
            idiom: "universal",
            color: { components: { red: "0x11", green: "0x22", blue: "0x33", alpha: "1.000" } },
          },
          {
            idiom: "universal",
            appearances: [{ appearance: "luminosity", value: "dark" }],
            color: { components: { red: "0xEE", green: "0xEE", blue: "0xEE", alpha: "1.000" } },
          },
        ],
      },
      null,
      2,
    );
    const lineOf = (text: string, from = 0) =>
      contents.slice(0, contents.indexOf(text, from)).split("\n").length;
    const file = "App/Assets.xcassets/Brand.colorset/Contents.json";
    const { reading } = await read(
      { ...APPS.swift.files(['let x = Color("Brand")']), [file]: contents },
      {
        colors: {
          top: { light: { value: "#112233", at: `${file}:1` } },
          brand: {
            light: { value: "#112233", at: `${file}:${lineOf('"components"')}` },
            dark: { value: "#eeeeee", at: `${file}:${lineOf('"appearances"') - 2}` },
          },
        },
      },
    );
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["top"]);
  });

  it("gives up Designlane's own scale of a kind the map gives, even when none of the map's is borne out", async () => {
    const scan = await scanRepo(await tempDir({ "App/Theme.swift": SWIFT_THEME }));
    const framework = scan.frameworks[0];
    if (!framework) throw new Error("no app");
    const at = { file: "App/Theme.swift", line: 10, start: 0, end: 0, kind: "literal" as const };
    framework.tokens.scales = {
      spacing: [
        { name: "md", value: 16, reference: "Theme.md", source: at.file, line: 10, uses: 1, location: at },
      ],
      radii: [],
    };
    const reading = await applyMap(scan, {
      version: 1,
      spacing: { "Theme.md": { value: 99, at: "App/Theme.swift:10" } },
    });
    expect(reading.scan.frameworks[0]?.tokens.scales).toBeUndefined();
  });

  it("reads the one definition at a line only for what's named for it, as light or dark", async () => {
    expect(
      await leftOut(
        "swift",
        [
          "static let surface = Color.white",
          "static let surfaceDark = Color(hex: 0x121212)",
          "static var brand: Color {",
          "  Color(hex: 0x3366CC)",
          "}",
        ],
        {
          colors: {
            "Color.surface": { light: { value: "#121212", at: "@2" } },
            "Color.card": { light: { value: "#ffffff", at: "@1" }, dark: { value: "#121212", at: "@2" } },
            "Color.accent": color("#3366cc", 4),
            "Color.brand": color("#3366cc", 4),
            "Color.sheet": { light: { value: "#ffffff", at: "@1" } },
          },
        },
      ),
    ).toEqual(["Color.accent", "Color.card", "Color.sheet", "Color.surface"]);
    expect(
      await leftOut(
        "swift",
        ["static let surface = Color.white", "static let surfaceDark = Color(hex: 0x121212)"],
        {
          colors: {
            "Color.surface": { light: { value: "#ffffff", at: "@1" }, dark: { value: "#121212", at: "@2" } },
          },
        },
      ),
    ).toEqual([]);
  });

  it("reads JavaScript keys only as an object's, and none it can't tell apart", async () => {
    expect(
      await leftOut(
        "js",
        [
          "export const theme = { light: { text: '#000000' }, dark: { text: '#ffffff' } };",
          "export const pick = (isDark: boolean) => isDark ? dark : '#ffffff';",
          "export const primary: string = '#3366ff';",
          "export const md: number = 16;",
          "export const styles = {",
          "  title: {",
          "    fontSize: 20,",
          "  },",
          "};",
        ],
        {
          colors: {
            "theme.dark.text": color("#000000", 1),
            "palette.dark": color("#ffffff", 2),
            primary: color("#3366ff", 3),
          },
          spacing: { md: { value: 16, at: "@4" } },
          textStyles: { "styles.title": { size: 20, at: "@7" } },
        },
      ),
    ).toEqual(["palette.dark", "theme.dark.text"]);
    const css = await read(
      { ...APPS.js.files([]), "src/tokens.css": ":root { --space-sm: 4px; --space-md: 8px; }" },
      {
        spacing: {
          "--space-md": { value: 8, at: "src/tokens.css:1" },
          "--space-sm": { value: 8, at: "src/tokens.css:1" },
        },
      },
    );
    expect(css.reading.unconfirmed.map((u) => u.reference)).toEqual(["--space-sm"]);
  });

  it("reads a weight written as a modifier or in the font's name as no regular one, and more of the platform's", async () => {
    expect(
      await leftOut(
        "swift",
        [
          "static let t = Font.system(size: 17).bold()",
          'static let u = Font.custom("Inter-Bold", size: 17)',
          "static let v = UIFont.systemFont(ofSize: 17)",
          "static let w = UIColor.white",
          "static let badge = FrameConfig(width: 28, cornerRadius: 14)",
        ],
        {
          textStyles: {
            t: { family: "system", size: 17, weight: "regular", at: "@1" },
            u: { family: "Inter", size: 17, weight: "regular", at: "@2" },
            v: { family: "system", size: 17, at: "@3" },
          },
          colors: { w: color("#ffffff", 4) },
          radii: { "FrameConfig.badge.cornerRadius": { value: 14, at: "@5" } },
        },
      ),
    ).toEqual(["t", "u"]);
    expect(
      await leftOut("kotlin", ["val Body = TextStyle(fontFamily = FontFamily.Default, fontSize = 16.sp)"], {
        textStyles: { Body: { family: "default", size: 16, at: "@1" } },
      }),
    ).toEqual([]);
  });

  it("reads no definition in a string, nor a style's property of another name or of a nested object", async () => {
    expect(
      await leftOut(
        "js",
        [
          'export const message = "x = Color.white;";',
          "export const body = { lineHeight: 20 };",
          "export const title = { nested: { fontSize: 12 }, fontSize: 24 };",
        ],
        {
          colors: { x: color("#ffffff", 1) },
          textStyles: {
            body: { size: 20, at: "@2" },
            "title.a": { size: 12, at: "@3" },
            title: { size: 24, at: "@3" },
          },
        },
      ),
    ).toEqual(["body", "title.a", "x"]);
  });

  it("keeps a weight given by a condition unchecked, never regular, and a color with an opacity the reading misses as none", async () => {
    // The condition may give the map's bold, so the style is kept by its size, its weight unplaced; but a weight is
    // given, so it isn't regular.
    expect(
      await leftOut(
        "kotlin",
        [
          "val Body = TextStyle(fontSize = 17.sp, fontWeight = if (flag) FontWeight.Bold else FontWeight.Normal)",
          "val Plain = TextStyle(fontSize = 17.sp, fontWeight = if (flag) FontWeight.Bold else FontWeight.Normal)",
        ],
        {
          textStyles: {
            Body: { size: 17, weight: "bold", at: "@1" },
            Plain: { size: 17, weight: "regular", at: "@2" },
          },
        },
      ),
    ).toEqual(["Plain"]);
    expect(
      await leftOut(
        "swift",
        ["let gone = Color(hex: 0xFFFFFF, opacity: 0)", "let point = Point(light: .white, dark: .black)"],
        {
          colors: { gone: color("#ffffff", 1), point: color("#ffffff", 2) },
        },
      ),
    ).toEqual(["gone", "point"]);
  });

  it("reads a theme's name through its own color, wherever the map lists it, and no dark it wasn't given", async () => {
    const file = APPS.kotlin.file;
    const lines = [
      "object Light { val accent = Color.White }",
      "object Dark { val accent = Color.Black }",
      "val primary = accent",
    ];
    const { reading } = await read(APPS.kotlin.files(lines), {
      colors: { accent: { light: { value: "#ffffff", at: `${file}:2` } } },
      themes: {
        Dark: {
          primary: { light: { value: "#ffffff", at: `${file}:4` } },
          accent: { light: { value: "#000000", at: `${file}:3` } },
        },
      },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["Dark: primary"]);
    expect(
      await leftOut("swift", ["let brand = Color(light: .white, dark: .black)", "let card = brand"], {
        colors: {
          brand: color("#ffffff", 1),
          card: { light: { value: "#ffffff", at: "@2" }, dark: { value: "#ffffff", at: "@2" } },
        },
      }),
    ).toEqual(["card"]);
  });

  it("reads an asset catalog's light color only from an entry for any appearance, its dark one only from dark's", async () => {
    const contents = JSON.stringify(
      {
        colors: [
          {
            idiom: "universal",
            appearances: [{ appearance: "luminosity", value: "dark" }],
            color: { components: { red: "0xEE", green: "0xEE", blue: "0xEE", alpha: "1.000" } },
          },
        ],
      },
      null,
      2,
    );
    const line = contents.slice(0, contents.indexOf('"components"')).split("\n").length;
    const file = "App/Assets.xcassets/Brand.colorset/Contents.json";
    const { reading } = await read(
      { ...APPS.swift.files(['let x = Color("Brand")', "let w = Color.white"]), [file]: contents },
      {
        colors: {
          light: { light: { value: "#eeeeee", at: `${file}:${line}` } },
          w: {
            light: { value: "#ffffff", at: "App/Theme.swift:3" },
            dark: { value: "#eeeeee", at: `${file}:${line}` },
          },
        },
      },
    );
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["light"]);
  });

  it("reads Swift's argument labels, but not those inside a value nor a parameter's label for its default", async () => {
    expect(
      await leftOut(
        "swift",
        [
          "static let palette = ColorPalette(accent: .black, contrastingLabel: .white)",
          "private let _background: Color = .init(red: 1, green: 1, blue: 1)",
          "static let surface = Color(hex: 0x121212)",
          "init(width: CGFloat, cornerRadius: CGFloat = 4) {}",
        ],
        {
          colors: {
            "Palette.contrastingLabel": color("#ffffff", 1),
            "Palette.accent": color("#000000", 1),
            "ThemedColor.themedBackground": color("#ffffff", 2),
            "Theme.surface": color("#121212", 3),
            "Theme.red": color("#ffffff", 2),
          },
          radii: { "Frame.cornerRadius": { value: 4, at: "@4" } },
        },
      ),
    ).toEqual(["Theme.red"]);
  });

  it("reads a quoted key that starts with a digit, by the name in its brackets", async () => {
    expect(
      await leftOut("js", ["export const space = {", "  '4px': 4,", "  '8px (Deprecated)': 8,", "};"], {
        spacing: {
          "space['4px']": { value: 4, at: "@2" },
          "space['8px (Deprecated)']": { value: 8, at: "@3" },
          "space['12px']": { value: 4, at: "@2" },
        },
      }),
    ).toEqual(["space['12px']"]);
  });

  it("reads a size call's one argument, not one of several or of another call", async () => {
    expect(
      await leftOut(
        "kotlin",
        [
          "val card = RoundedCornerShape(size = 12.dp)",
          "val chip = RoundedCornerShape(8.dp)",
          "val top = RoundedCornerShape(topStart = 8.dp, topEnd = 8.dp)",
          "val dialog = PaddingValues(vertical = 24.dp)",
          "val other = Spacer(size = 8.dp)",
        ],
        {
          radii: {
            card: { value: 12, at: "@1" },
            chip: { value: 8, at: "@2" },
            top: { value: 8, at: "@3" },
            other: { value: 8, at: "@5" },
          },
          spacing: { dialog: { value: 24, at: "@4" } },
        },
      ),
    ).toEqual(["other", "top"]);
  });

  it("reads a Compose family from its font resource, or the family variable it's given", async () => {
    expect(
      await leftOut(
        "kotlin",
        [
          "val appFont = FontFamily(Font(R.font.roboto_regular_mono))",
          "val Code = TextStyle(fontFamily = appFont, fontSize = 14.sp)",
          "val Body = TextStyle(fontFamily = FontFamily(Font(R.font.inter_variable)), fontSize = 16.sp)",
          "val Other = TextStyle(fontFamily = FontFamily(Font(R.font.lato)), fontSize = 16.sp)",
          "val Mono = TextStyle(fontFamily = appFont, fontSize = 14.sp)",
          "val Serif = TextStyle(fontFamily = appFont, fontSize = 14.sp)",
        ],
        {
          textStyles: {
            Code: { family: "Roboto Mono", size: 14, at: "@2" },
            Body: { family: "Inter", size: 16, at: "@3" },
            Other: { family: "Inter", size: 16, at: "@4" },
            Mono: { family: "Mono", size: 14, at: "@5" },
            Serif: { family: "Roboto Serif", size: 14, at: "@6" },
          },
        },
      ),
    ).toEqual(["Mono", "Other", "Serif"]);
  });
});

describe("agent map: a text style checked part by part", () => {
  const RN = {
    "package.json": '{ "dependencies": { "react-native": "0.76.0" } }',
    "src/S.tsx": 'import { View } from "react-native";\nexport function S() { return <View />; }',
    "src/styles/variables.ts": ["export default {", "  fontSizeSmall: 9,", "  fontSizeLarge: 20,", "};"].join(
      "\n",
    ),
    "src/styles/typography.ts": [
      "import variables from './variables';",
      "const fontScale = {",
      "  small: variables.fontSizeSmall,",
      "};",
      "const lineHeightScale = {",
      "  small: 12,",
      "};",
      "export const textVariants = {",
      "  finePrint: {",
      "    ...fontFamilyScale.regular,",
      "    fontSize: fontScale.small,",
      "    lineHeight: lineHeightScale.small,",
      "  },",
      "  heading: {",
      "    fontSize: fontScale.small,",
      "  },",
      "};",
    ].join("\n"),
  };

  it("keeps a style by the parts it reads, and leaves out those from a spread, not taking them from the map", async () => {
    const { reading, tokens, at } = await read(RN, {
      textStyles: {
        "textVariants.finePrint": {
          family: "Brand Sans",
          size: 9,
          weight: "bold",
          at: "src/styles/typography.ts:9",
        },
      },
    });
    expect(reading.unconfirmed).toEqual([]);
    const style = tokens?.typeStyles.find((s) => s.reference === "textVariants.finePrint");
    expect(style).toMatchObject({ family: "", size: 9, inherits: ["family", "weight"] });
    expect(Object.keys(style?.locations ?? {})).toEqual(["fontSize"]);
    expect(at(style?.locations?.fontSize)).toBe("9");
  });

  it("follows a size's names to the number, across files and a default import, owner by owner", async () => {
    const { tokens, at } = await read(RN, {
      textStyles: { "textVariants.finePrint": { size: 9, at: "src/styles/typography.ts:9" } },
    });
    const size = tokens?.typeStyles.find((s) => s.reference === "textVariants.finePrint")?.locations
      ?.fontSize;
    // `lineHeightScale.small` is 12, but it's another owner's `small`.
    expect([size?.file, at(size)]).toEqual(["src/styles/variables.ts", "9"]);
    expect(
      size?.via?.map((v) => [v.file, v.line, RN[v.file as keyof typeof RN].slice(v.start, v.end)]),
    ).toEqual([
      ["src/styles/typography.ts", 11, "fontScale.small"],
      ["src/styles/typography.ts", 3, "variables.fontSizeSmall"],
    ]);
  });

  it("refuses a part the code gives otherwise, or leaves at the default, whatever else it can't read", async () => {
    const { reading } = await read(RN, {
      textStyles: {
        "textVariants.finePrint": { size: 12, at: "src/styles/typography.ts:9" },
        "textVariants.heading": { size: 9, weight: "bold", at: "src/styles/typography.ts:14" },
      },
    });
    expect(reading.unconfirmed.map((u) => [u.reference, u.why])).toEqual([
      ["textVariants.finePrint", "fontScale.small is 9, not 12"],
      // Nothing it's built on gives a weight, so it's regular.
      ["textVariants.heading", "the weight bold isn't written there"],
    ]);
  });

  it("reads the one size a call it's built with gives, and refuses a style it reads nothing of", async () => {
    const { reading, tokens, at } = await read(
      APPS.kotlin.files([
        "val Body = AppTextStyle(TextStyle(fontSize = 16.sp))",
        "val Copy = Body.copy(color = Color.Red)",
        "val Both = AppTextStyle(TextStyle(fontSize = 16.sp), TextStyle(fontSize = 12.sp))",
      ]),
      {
        textStyles: {
          Body: { size: 16, at: "app/src/main/java/a/Theme.kt:2" },
          Copy: { size: 16, at: "app/src/main/java/a/Theme.kt:3" },
          Both: { size: 16, at: "app/src/main/java/a/Theme.kt:4" },
        },
      },
    );
    expect(at(tokens?.typeStyles.find((s) => s.reference === "Body")?.locations?.fontSize)).toBe("16.sp");
    expect(reading.unconfirmed.map((u) => [u.reference, u.why])).toEqual([
      ["Copy", "no size is written there"],
      ["Both", "no size is written there"],
    ]);
  });

  it("takes a size from its own owners only, not a nested object's, another import's, or a namesake's", async () => {
    const files = {
      "package.json": '{ "dependencies": { "react-native": "0.76.0" } }',
      "src/S.tsx": 'import { View } from "react-native";\nexport function S() { return <View />; }',
      "src/sizes.ts": "export default {\n  small: compute(),\n};",
      "src/other.ts": "export const variables = {\n  small: 12,\n};",
      "src/theme.ts": [
        "import variables from './sizes';",
        "const light = {",
        "  fontScale: {",
        '    note: "}",',
        "    small: 14,",
        "  },",
        "};",
        "const dark = {",
        "  fontScale: {",
        "    small: 12,",
        "  },",
        "};",
        "export const styles = {",
        "  nested: { label: { fontSize: 12 } },",
        "  imported: { fontSize: variables.small },",
        "  lit: { fontSize: light.fontScale.small },",
        "};",
      ].join("\n"),
    };
    const { reading, tokens, at } = await read(files, {
      textStyles: {
        "styles.nested": { size: 12, at: "src/theme.ts:14" },
        "styles.imported": { size: 12, at: "src/theme.ts:15" },
        "styles.lit": { size: 14, at: "src/theme.ts:16" },
      },
    });
    expect(reading.unconfirmed.map((u) => [u.reference, u.why])).toEqual([
      ["styles.nested", "no size is written there"],
      // `./sizes` computes it; `other.ts`'s `variables` isn't the one imported.
      ["styles.imported", "variables.small isn't defined once in the app as a number"],
    ]);
    // `light`'s, past a string with a brace in it, not `dark`'s.
    const lit = tokens?.typeStyles.find((s) => s.reference === "styles.lit")?.locations?.fontSize;
    expect([lit?.line, at(lit)]).toEqual([5, "14"]);
  });
});

describe("agent map: an Android color written as another's name", () => {
  const files = {
    "app/src/main/res/values/colors.xml": [
      "<resources>",
      '  <color name="blue_500">#FF2196F3</color>',
      '  <color name="primary">@color/blue_500</color>',
      "</resources>",
    ].join("\n"),
    "app/src/main/res/values/styles.xml": [
      "<resources>",
      '  <style name="Theme.App" parent="Theme.Material3.Light">',
      '    <item name="colorPrimary">@color/blue_500</item>',
      '    <item name="colorAccent">@color/unread</item>',
      "  </style>",
      "</resources>",
    ].join("\n"),
    "app/src/main/java/a/S.kt":
      'import androidx.compose.runtime.Composable\n@Composable fun S() { Text("a", color = colorResource(R.color.primary)) }',
  };

  it("reads a resource or a theme's item through the color it names, however the map spells that one", async () => {
    const { reading, tokens, at } = await read(files, {
      colors: {
        // Designlane reads `blue_500` as `R.color.blue_500` too: the same place, so one color.
        "@color/blue_500": { light: { value: "#2196f3", at: "app/src/main/res/values/colors.xml:2" } },
        "R.color.primary": { light: { value: "#2196f3", at: "app/src/main/res/values/colors.xml:3" } },
        "?attr/colorPrimary": { light: { value: "#2196f3", at: "app/src/main/res/values/styles.xml:3" } },
      },
    });
    expect(reading.unconfirmed).toEqual([]);
    const primary = tokens?.colors.find((c) => c.reference === "?attr/colorPrimary")?.locations?.light;
    expect([primary?.file, at(primary)]).toEqual(["app/src/main/res/values/colors.xml", "#FF2196F3"]);
    expect(primary?.via?.map((v) => [v.file, v.line])).toEqual([["app/src/main/res/values/styles.xml", 3]]);
  });

  it("refuses one the named color doesn't bear out, or naming a color Designlane didn't read", async () => {
    const { reading } = await read(files, {
      colors: {
        "R.color.primary": { light: { value: "#ff0000", at: "app/src/main/res/values/colors.xml:3" } },
        "?attr/colorAccent": { light: { value: "#ff0000", at: "app/src/main/res/values/styles.xml:4" } },
      },
    });
    expect(reading.unconfirmed.map((u) => [u.reference, u.why])).toEqual([
      ["R.color.primary", "@color/blue_500 is #2196f3 there, not #ff0000"],
      ["?attr/colorAccent", "it's written as the name of a color Designlane couldn't confirm"],
    ]);
  });

  it("reads a resource's name as that resource only, never a constant of the name in code", async () => {
    const { reading } = await read(
      { ...files, "app/src/main/java/a/Palette.kt": "val blue_500 = Color(0xFFFF0000)" },
      {
        colors: {
          blue_500: { light: { value: "#ff0000", at: "app/src/main/java/a/Palette.kt:1" } },
          "R.color.primary": { light: { value: "#ff0000", at: "app/src/main/res/values/colors.xml:3" } },
        },
      },
    );
    expect(reading.unconfirmed.map((u) => [u.reference, u.why])).toEqual([
      ["R.color.primary", "@color/blue_500 is #2196f3 there, not #ff0000"],
    ]);
  });
});

describe("agent map: references to one place", () => {
  it("are one color only with the same values: not two at different opacities of it", async () => {
    const { reading } = await read(
      {
        "App/Theme.swift": [
          "import SwiftUI",
          "enum Palette { static let blue = Color(hex: 0x3366CC) }",
          "enum A { static let ink = Palette.blue.opacity(0.5) }",
          "enum B { static let ink = Palette.blue.opacity(0.8) }",
          "enum C { static let text = ink }",
          'struct S: View { var body: some View { Text("a") } }',
        ].join("\n"),
      },
      {
        colors: {
          "Palette.blue": { light: { value: "#3366cc", at: "App/Theme.swift:2" } },
          "A.ink": { light: { value: "#3366cc80", at: "App/Theme.swift:3" } },
          "B.ink": { light: { value: "#3366cccc", at: "App/Theme.swift:4" } },
          "C.text": { light: { value: "#3366cc80", at: "App/Theme.swift:5" } },
        },
      },
    );
    // `ink` could be either, so `text` isn't read through it.
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["C.text"]);
  });
});

describe("agent map: colors a JSON file names", () => {
  const files = {
    "package.json": '{ "dependencies": { "react-native": "0.76.0" } }',
    "src/S.tsx": 'import { View } from "react-native";\nexport function S() { return <View />; }',
    "src/styles/theme.json": [
      "{",
      '  "colors": {',
      '    "primary": "#5D8017",',
      '    "muted": "rgba(0, 0, 0, 0.5)",',
      '    "link": "primary",',
      '    "primaryDisabled": "#5D8017"',
      "  }",
      "}",
    ].join("\n"),
  };

  it("reads each key's color like code's, not as an asset catalog's", async () => {
    const { reading, tokens, at } = await read(files, {
      colors: {
        "colors.primary": { light: { value: "#5d8017", at: "src/styles/theme.json:3" } },
        "colors.muted": { light: { value: "#00000080", at: "src/styles/theme.json:4" } },
      },
    });
    expect(reading.unconfirmed).toEqual([]);
    expect(at(tokens?.colors.find((c) => c.reference === "colors.primary")?.locations?.light)).toBe(
      "#5D8017",
    );
    expect(tokens?.colors.find((c) => c.reference === "colors.muted")?.kind).toBe("code");
  });

  it("refuses another key's color, one only named like it, or a string naming one", async () => {
    const { reading } = await read(files, {
      colors: {
        "colors.accent": { light: { value: "#5d8017", at: "src/styles/theme.json:3" } },
        "colors.link": { light: { value: "#5d8017", at: "src/styles/theme.json:5" } },
        "colors.primary": { light: { value: "#5d8017", at: "src/styles/theme.json:6" } },
      },
    });
    expect(reading.unconfirmed.map((u) => [u.reference, u.why])).toEqual([
      ["colors.accent", "no color is written there"],
      ["colors.link", "no color is written there"],
      // A key only named like it is another's: what holds the line is the whole `colors` object, no color.
      ["colors.primary", "no color is written there"],
    ]);
  });
});

describe("agent map: getters, numeric keys and array elements", () => {
  it("reads a Kotlin getter below its property, and a color resource through the resource", async () => {
    const files = {
      "app/src/main/res/values/colors.xml":
        '<resources>\n  <color name="blossom20">#FFEADAFD</color>\n</resources>',
      "app/src/main/java/a/Theme.kt": [
        "import androidx.compose.runtime.Composable",
        "val Blossom20",
        "    @Composable",
        "    @ReadOnlyComposable",
        "    get() = colorResource(R.color.blossom20)",
        "val Ink",
        "    get() = Color(0xFF112233)",
        '@Composable fun S() { Text("a", color = Blossom20) }',
      ].join("\n"),
    };
    const { reading, tokens, at } = await read(files, {
      colors: {
        Blossom20: { light: { value: "#eadafd", at: "app/src/main/java/a/Theme.kt:2" } },
        Ink: { light: { value: "#112233", at: "app/src/main/java/a/Theme.kt:6" } },
      },
    });
    expect(reading.unconfirmed).toEqual([]);
    const ink = tokens?.colors.find((c) => c.reference === "Ink")?.locations?.light;
    // The line its value is on, for an edit to find it there.
    expect([ink?.line, at(ink)]).toEqual([7, "Color(0xFF112233)"]);
    const blossom = tokens?.colors.find((c) => c.reference === "Blossom20")?.locations?.light;
    expect([blossom?.file, blossom?.via?.[0]?.line]).toEqual(["app/src/main/res/values/colors.xml", 5]);
  });

  it("reads a scale's numeric key and an array's element, but no element a spread may move", async () => {
    expect(
      await leftOut(
        "js",
        [
          "export const spacing = {",
          "  0.5: 2,",
          "  1: 4,",
          "};",
          "export const space = [0, 2, 4, 8];",
          "export const moved = [...base, 2, 4];",
        ],
        {
          spacing: {
            "spacing[0.5]": { value: 2, at: "@2" },
            "spacing[1]": { value: 4, at: "@3" },
            "space[2]": { value: 4, at: "@5" },
            "space[3]": { value: 4, at: "@5" },
            "moved[1]": { value: 2, at: "@6" },
          },
        },
      ),
    ).toEqual(["moved[1]", "space[3]"]);
  });
});

describe("agent map: a Swift switch case that runs statements first", () => {
  it("isn't read as its first statement's value", async () => {
    const lines = [
      "enum Type {",
      "  case title",
      "  var font: Font {",
      "    switch self {",
      "    case .title: let size = 28; return .system(size: size * 2)",
      "    }",
      "  }",
      "}",
    ];
    const { reading } = await read(APPS.swift.files(lines), {
      textStyles: { "Type.title": { family: "system", size: 28, at: "App/Theme.swift:6" } },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["Type.title"]);
    const multiline = await read(
      APPS.swift.files([
        "enum Type {",
        "  case title",
        "  var font: Font {",
        "    switch self {",
        "    case .title: configure(size: 28)",
        "      return .system(size: 56)",
        "    }",
        "  }",
        "}",
      ]),
      { textStyles: { "Type.title": { family: "system", size: 28, at: "App/Theme.swift:6" } } },
    );
    expect(multiline.reading.unconfirmed.map((u) => u.reference)).toEqual(["Type.title"]);
    const sideEffect = await read(
      APPS.swift.files([
        "enum Type {",
        "  case title",
        "  var font: Font {",
        "    switch self {",
        "    case .title: configure(size: 28)",
        "    }",
        "    return .system(size: 56)",
        "  }",
        "}",
      ]),
      { textStyles: { "Type.title": { family: "system", size: 28, at: "App/Theme.swift:6" } } },
    );
    expect(sideEffect.reading.unconfirmed.map((u) => u.reference)).toEqual(["Type.title"]);
    const qualified = await read(
      APPS.swift.files([
        "enum Type {",
        "  case title",
        "  var font: Font {",
        "    switch self {",
        "    case .title: self.configure(size: 28)",
        "    }",
        "    return .system(size: 56)",
        "  }",
        "}",
      ]),
      { textStyles: { "Type.title": { family: "system", size: 28, at: "App/Theme.swift:6" } } },
    );
    expect(qualified.reading.unconfirmed.map((u) => u.reference)).toEqual(["Type.title"]);
    for (const call of ["Self.configure(size: 28)", "Type.configure(size: 28)"]) {
      const { reading: statics } = await read(
        APPS.swift.files([
          "enum Type {",
          "  case title",
          "  var font: Font {",
          "    switch self {",
          `    case .title: ${call}`,
          "    }",
          "    return .system(size: 56)",
          "  }",
          "}",
        ]),
        { textStyles: { "Type.title": { family: "system", size: 28, at: "App/Theme.swift:6" } } },
      );
      expect(statics.unconfirmed.map((u) => u.reference)).toEqual(["Type.title"]);
    }
    const body = (switchLine: string, after: string[]) =>
      APPS.swift.files([
        "enum Type {",
        "  case title",
        "  var size: CGFloat {",
        switchLine,
        "    case .title: 28",
        "    }",
        ...after,
        "  }",
        "}",
      ]);
    const size = { spacing: { "Type.title": { value: 28, at: "App/Theme.swift:6" } } };
    // Dropped: a statement, then the getter returns another value.
    const dropped = await read(body("    switch self {", ["    return 56"]), size);
    expect(dropped.reading.unconfirmed.map((u) => u.reference)).toEqual(["Type.title"]);
    // Dropped too: in a block that isn't the getter's body, or a labelled statement.
    for (const [switchLine, after] of [
      ["    if true { switch self {", ["    }", "    return 56"]],
      ["    discarded: switch self {", ["    return 56"]],
      ["    if get { switch self {", ["    }", "    return 56"]],
    ] as const) {
      const statement = await read(body(switchLine, [...after]), size);
      expect(statement.reading.unconfirmed.map((u) => u.reference)).toEqual(["Type.title"]);
    }
    // A value: the getter's whole body, or returned.
    for (const switchLine of ["    switch self {", "    return switch self {"]) {
      const value = await read(body(switchLine, []), size);
      expect(value.reading.unconfirmed).toEqual([]);
    }
  });
});

describe("agent map: values below their name, Swift switch cases, and Android styles", () => {
  it("reads a Kotlin value starting on the line below its `=`", async () => {
    expect(
      await leftOut("kotlin", ["val Title =", "    TextStyle(fontSize = 20.sp)"], {
        textStyles: { Title: { size: 20, at: "@1" } },
      }),
    ).toEqual([]);
  });

  it("reads a switch case's value, its family and weight left to wherever else they're given", async () => {
    const lines = [
      "enum Style {",
      "  case title, headline",
      "  var size: CGFloat {",
      "    switch self {",
      "    case .title: return 28",
      "    case .headline: return 17",
      "    }",
      "  }",
      "  var font: Font {",
      "    switch self {",
      "    case .title: return .brandFont(size: 28, weight: .bold)",
      "    case .headline: return .system(size: 17)",
      "    }",
      "  }",
      "  var color: String {",
      "    switch self {",
      '    case .title: return "#3366cc"',
      "    }",
      "  }",
      "}",
    ];
    const { reading, tokens } = await read(APPS.swift.files(lines), {
      colors: { "Style.title": { light: { value: "#3366cc", at: "App/Theme.swift:18" } } },
      textStyles: {
        // A size alone, and the app's own font helper: what they don't write may be given elsewhere.
        "Size.title": { family: "Brand", size: 28, weight: "semibold", at: "App/Theme.swift:6" },
        "Font.title": { family: "Brand", size: 28, weight: "bold", at: "App/Theme.swift:12" },
        // The platform's call writes no weight, so it's regular.
        "Font.headline": { size: 17, weight: "bold", at: "App/Theme.swift:13" },
      },
    });
    expect(reading.unconfirmed.map((u) => [u.reference, u.why])).toEqual([
      ["Font.headline", "the weight bold isn't written there"],
    ]);
    expect(tokens?.typeStyles.find((s) => s.reference === "Font.title")).toMatchObject({
      size: 28,
      weight: "bold",
      inherits: ["family"],
    });
  });

  it("reads an Android style's items, a size through its dimension, and leaves a parent's to the parent", async () => {
    const files = {
      "app/src/main/res/values/dimens.xml":
        '<resources>\n  <dimen name="text_large">22sp</dimen>\n</resources>',
      "app/src/main/res/values-sw600dp/dimens.xml":
        '<resources>\n  <dimen name="text_large">26sp</dimen>\n</resources>',
      "app/src/main/res/values/styles.xml": [
        "<resources>",
        '  <style name="H1">',
        '    <item name="android:fontFamily">sans-serif</item>',
        '    <item name="android:textStyle">bold</item>',
        '    <item name="android:textSize">24sp</item>',
        "  </style>",
        '  <style name="Text.Large" parent="Base">',
        '    <item name="android:textSize">@dimen/text_large</item>',
        "  </style>",
        "</resources>",
      ].join("\n"),
      "app/src/main/java/a/S.kt":
        'import androidx.compose.runtime.Composable\n@Composable fun S() { Text("a") }',
    };
    const { reading, tokens, at } = await read(files, {
      textStyles: {
        "@style/H1": {
          family: "sans-serif",
          size: 24,
          weight: "bold",
          at: "app/src/main/res/values/styles.xml:2",
        },
        "R.style.Text_Large": { size: 22, weight: "medium", at: "app/src/main/res/values/styles.xml:7" },
      },
    });
    expect(reading.unconfirmed).toEqual([]);
    const h1 = tokens?.typeStyles.find((s) => s.reference === "@style/H1")?.locations;
    // Its `textStyle` flags are read, but have no place: an edit doesn't write them.
    expect([at(h1?.fontSize), at(h1?.fontFamily), h1?.fontWeight]).toEqual(["24sp", "sans-serif", undefined]);
    expect(tokens?.typeStyles.find((s) => s.reference === "@style/H1")?.weight).toBe("bold");
    const large = tokens?.typeStyles.find((s) => s.reference === "R.style.Text_Large");
    // The default resources' dimension, not a qualified folder's; the weight may be the parent's.
    expect(large?.locations?.fontSize?.file).toBe("app/src/main/res/values/dimens.xml");
    expect(large?.inherits).toContain("weight");
  });

  it("reads no items for a self-closing style, a dotted name's parent, and R.style names as generated", async () => {
    const files = {
      "app/src/main/res/values/styles.xml": [
        "<resources>",
        '  <style name="Empty" parent="Base"/>',
        '  <style name="Other"><item name="android:textSize">99sp</item></style>',
        '  <style name="Base"><item name="android:textStyle">bold</item></style>',
        '  <style name="Base.Child"><item name="android:textSize">20sp</item></style>',
        '  <style name="Widget_Title"><item name="android:textSize">18sp</item></style>',
        '  <style name="Title.Bold" parent="Widget_Title"><item name="android:textStyle">bold</item></style>',
        '  <style name="TitleLarge"><item name="android:textSize">18sp</item></style>',
        '  <style name="Italic.Bold" parent="Widget_Title"><item name="android:textStyle">italic|bold</item></style>',
        "</resources>",
      ].join("\n"),
      "app/src/main/java/a/S.kt":
        'import androidx.compose.runtime.Composable\n@Composable fun S() { Text("a") }',
    };
    const { reading, tokens } = await read(files, {
      textStyles: {
        "@style/Empty": { size: 99, at: "app/src/main/res/values/styles.xml:2" },
        "@style/Base.Child": { size: 20, weight: "regular", at: "app/src/main/res/values/styles.xml:5" },
        "R.style.Widget_Title": { size: 18, at: "app/src/main/res/values/styles.xml:6" },
        // Only its weight is read, its size its parent's, and the weight has no place: still borne out.
        "@style/Title.Bold": { size: 18, weight: "bold", at: "app/src/main/res/values/styles.xml:7" },
        // Only a style of its exact name, and its flags in any order.
        "R.style.Title": { size: 18, at: "app/src/main/res/values/styles.xml:8" },
        "@style/Italic.Bold": { size: 18, weight: "bold", at: "app/src/main/res/values/styles.xml:9" },
      },
    });
    expect(reading.unconfirmed.map((u) => [u.reference, u.why])).toEqual([
      ["@style/Empty", "no size is written there"],
      ["R.style.Title", "no Title is defined there"],
    ]);
    // `Base.Child` may take its weight from `Base`, so it isn't taken to be regular.
    expect(tokens?.typeStyles.find((s) => s.reference === "@style/Base.Child")?.inherits).toContain("weight");
  });
});

describe("agent map: a Swift case of several names", () => {
  it("gives each name the case's value", async () => {
    expect(
      await leftOut(
        "swift",
        [
          "enum Size {",
          "  case body, caption",
          "  var points: CGFloat {",
          "    switch self {",
          "    case .body, .caption: return 14",
          "    }",
          "  }",
          "}",
        ],
        { textStyles: { "Size.body": { size: 14, at: "@5" }, "Size.caption": { size: 14, at: "@5" } } },
      ),
    ).toEqual([]);
  });
});

describe("agent map: a color at an opacity of its own", () => {
  it("reads a Swift literal with opacity after it, rounded either way, and refuses another opacity", async () => {
    expect(
      await leftOut(
        "swift",
        [
          'let shadow = Color(hex: "aeaec0").opacity(0.4)',
          "let tint = UIColor(red: 1, green: 0, blue: 0, alpha: 1).withAlphaComponent(0.5)",
          'let wrong = Color(hex: "aeaec0").opacity(0.4)',
        ],
        {
          colors: {
            shadow: color("#aeaec066", 1),
            tint: color("#ff000080", 2),
            wrong: color("#aeaec0", 3),
          },
        },
      ),
    ).toEqual(["wrong"]);
  });

  it("reads Compose's copy of a color at its own opacity", async () => {
    expect(
      await leftOut(
        "kotlin",
        [
          "val Blue50 = Color(0xFF3366CC)",
          "val Scrim = Blue50.copy(alpha = .5f)",
          "val Other = Blue50.copy(alpha = 0.2f)",
        ],
        {
          colors: { Blue50: color("#3366cc", 1), Scrim: color("#3366cc80", 2), Other: color("#3366cc80", 3) },
        },
      ),
    ).toEqual(["Other"]);
  });
});

describe("agent map: a literal with opacity, and a name built on it", () => {
  it("reads the name through either rounding of the literal's opacity", async () => {
    expect(
      await leftOut("swift", ['let shadow = Color(hex: "3366cc").opacity(0.5)', "let alias = shadow"], {
        colors: { shadow: color("#3366cc7f", 1), alias: color("#3366cc80", 2) },
      }),
    ).toEqual([]);
  });
});

describe("agent map: an app's own call giving a color per appearance", () => {
  it("reads its light and dark arguments by their labels, a hex number where the call says hex", async () => {
    const lines = [
      "enum Palette {",
      "  static let backdrop = DynamicColor(lightHex: 0xE4E4E4, darkHex: 0x050505)",
      "  static let urlBar = DynamicColor(lightColor: .white, darkColor: .black)",
      "  static var ultramarine: UIColor {",
      "    UIColor.byRGBHex(",
      "      light: 0x2267F5,",
      "      lightHighContrast: 0x0A43B9,",
      "      dark: 0x2D70FA,",
      "    )",
      "  }",
      "  static let faded = DynamicColor(lightColor: .white, darkColor: .black, alpha: 0.5)",
      "  static var point: HexPoint {",
      "    HexPoint(",
      "      light: 0x2267F5,",
      "      dark: 0x2D70FA,",
      "    )",
      "  }",
      "}",
    ];
    const pair = (light: string, dark: string, line: number, darkLine = line) => ({
      light: { value: light, at: `App/Theme.swift:${line + 1}` },
      dark: { value: dark, at: `App/Theme.swift:${darkLine + 1}` },
    });
    const { reading } = await read(APPS.swift.files(lines), {
      colors: {
        "Palette.backdrop": pair("#e4e4e4", "#050505", 2),
        "Palette.urlBar": pair("#ffffff", "#000000", 3),
        // Each on its own line of a call over several.
        "Palette.ultramarine": pair("#2267f5", "#2d70fa", 6, 8),
        // An opacity neither color holds.
        "Palette.faded": pair("#ffffff", "#000000", 11),
        // Not a call that makes a color, whatever its labels say.
        "Palette.point": pair("#2267f5", "#2d70fa", 14, 15),
      },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["Palette.faded", "Palette.point"]);
  });
});

describe("agent map: a nested key named the way Tailwind joins it", () => {
  it("reads `gray-50` as the `50` of `gray`, and a key with a dash as itself", async () => {
    const lines = [
      "export const colors = {",
      "  gray: {",
      "    50: 'hsl(0, 0%, 97.5%)',",
      "    'ring-text': '#112233',",
      "  },",
      "  grayDark: {",
      "    50: '#111113',",
      "  },",
      "};",
    ];
    const at = (index: number) => `src/theme.ts:${index + 2}`;
    const { reading } = await read(APPS.js.files(lines), {
      colors: {
        "gray-50": { light: { value: "#f9f9f9", at: at(2) }, dark: { value: "#111113", at: at(6) } },
        // The dark object named whole.
        "grayDark-50": { light: { value: "#111113", at: at(6) } },
        "gray.ring-text": { light: { value: "#112233", at: at(3) } },
        // No `100` there: the line's color is another's.
        "gray-100": { light: { value: "#f9f9f9", at: at(2) } },
        // A `50` of another's.
        "blue-50": { light: { value: "#f9f9f9", at: at(2) } },
      },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["gray-100", "blue-50"]);
  });

  it("doesn't read a ternary's branch on its own line as a key", async () => {
    const lines = ["export const colors = {", "  gray: { base: flag ?", "    50 : '#112233' },", "};"];
    const { reading } = await read(APPS.js.files(lines), {
      colors: { "gray-50": { light: { value: "#112233", at: "src/theme.ts:4" } } },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["gray-50"]);
    for (const between of [[], [`  /* ${"x".repeat(220)} */`]]) {
      const spacing = await read(
        APPS.js.files(["export const space = { base: flag ?", ...between, "  1 : 4 };"]),
        {
          spacing: { "space[1]": { value: 4, at: `src/theme.ts:${3 + between.length}` } },
        },
      );
      expect(spacing.reading.unconfirmed.map((u) => u.reference)).toEqual(["space[1]"]);
    }
  });

  it("doesn't read a path in a type", async () => {
    const { reading } = await read(APPS.js.files(["type Colors = {", "  gray: { 50: '#112233' };", "};"]), {
      colors: { "gray-50": { light: { value: "#112233", at: "src/theme.ts:3" } } },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["gray-50"]);
  });

  it("doesn't read a path through an object something goes on from", async () => {
    const { reading } = await read(
      APPS.js.files(["export const colors = {", "  gray: { 50: '#112233' }[50],", "};"]),
      {
        colors: { "gray-50": { light: { value: "#112233", at: "src/theme.ts:3" } } },
      },
    );
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["gray-50"]);
  });

  it("reads a JSON key's path, and not a ternary's branch as a key", async () => {
    const files = {
      ...APPS.js.files([
        "export const colors = flag ?",
        "  gray : {",
        "  50: '#112233',",
        "};",
        'export const other = flag ? "a,gray" : {',
        "  50: '#112233',",
        "};",
      ]),
      "src/colors.json": '{\n  "gray": {\n    "50": "#445566"\n  }\n}',
    };
    const { reading } = await read(files, {
      colors: {
        "gray-50": { light: { value: "#445566", at: "src/colors.json:3" } },
        "colors.gray-50": { light: { value: "#112233", at: "src/theme.ts:4" } },
        "other.gray-50": { light: { value: "#112233", at: "src/theme.ts:7" } },
      },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["colors.gray-50", "other.gray-50"]);
  });
});

describe("agent map: a palette enum and the colors made from it", () => {
  const lines = [
    "enum ColorStudio: String {",
    '  case pink90 = "4f092a"',
    '  case gray50 = "646970"',
    '  case gray30 = "8c8f94"',
    "}",
    '@available(*, deprecated, message: "enum Palette: String")',
    "enum Code: String {",
    '  case pink90 = "4f092a"',
    "}",
    "enum ProtocolOrdering: String {",
    '  case first = "abcdef"',
    "}",
    "enum PaletteIDs: String {",
    "  enum ID: Swift.String {",
    '    case pink90 = "4f092a"',
    "  }",
    "}",
    "extension UIColor {",
    "  static var secondaryText: UIColor {",
    "    UIColor(lightColor: .gray50, darkColor: .gray30)",
    "  }",
    "  static var tint: UIColor {",
    "    UIColor(studioColor: .pink90)",
    "  }",
    "}",
  ];
  const at = (index: number) => `App/Theme.swift:${index + 2}`;
  const color = (value: string, index: number) => ({ light: { value, at: at(index) } });

  it("reads hex digits without a `#` as colors only in an enum named for colors", async () => {
    const { reading } = await read(APPS.swift.files(lines), {
      colors: {
        "ColorStudio.pink90": color("#4f092a", 1),
        "Code.pink90": color("#4f092a", 7),
        // Not an enum of colors, though its name has the letters.
        "ProtocolOrdering.first": color("#abcdef", 10),
        // In an enum of its own, though inside a palette's.
        "PaletteIDs.ID.pink90": color("#4f092a", 14),
      },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual([
      "Code.pink90",
      "ProtocolOrdering.first",
      "PaletteIDs.ID.pink90",
    ]);
  });

  it("reads a pair of names through the names", async () => {
    const {
      reading,
      tokens,
      at: written,
    } = await read(APPS.swift.files(lines), {
      colors: {
        "ColorStudio.pink90": color("#4f092a", 1),
        "ColorStudio.gray50": color("#646970", 2),
        "ColorStudio.gray30": color("#8c8f94", 3),
        "UIColor.secondaryText": {
          light: { value: "#646970", at: at(18) },
          dark: { value: "#8c8f94", at: at(18) },
        },
      },
    });
    expect(reading.unconfirmed).toEqual([]);
    const text = tokens?.colors.find((c) => c.reference === "UIColor.secondaryText");
    expect(text).toMatchObject({ light: "#646970", dark: "#8c8f94" });
    // Each is where the palette writes it, reached through its name.
    expect(written(text?.locations?.dark)).toBe("8c8f94");
  });

  it("refuses a side the name gives another value, and a call of the app's own given one name", async () => {
    const { reading } = await read(APPS.swift.files(lines), {
      colors: {
        "ColorStudio.pink90": color("#4f092a", 1),
        "ColorStudio.gray50": color("#646970", 2),
        "ColorStudio.gray30": color("#8c8f94", 3),
        // The dark side is gray30's, not gray50's.
        "UIColor.secondaryText": {
          light: { value: "#646970", at: at(18) },
          dark: { value: "#646970", at: at(18) },
        },
        // Its initializer may change the color.
        "UIColor.tint": color("#4f092a", 21),
      },
    });
    expect(reading.unconfirmed.map((u) => [u.reference, u.kind])).toEqual([
      ["UIColor.secondaryText", "other-value"],
      ["UIColor.tint", "no-color"],
    ]);
  });
});

describe("agent map: a color by its asset's generated symbol", () => {
  const colorset = (red: string) =>
    JSON.stringify(
      {
        colors: [
          {
            idiom: "universal",
            color: {
              "color-space": "srgb",
              components: { red, green: "0x66", blue: "0xCC", alpha: "1.000" },
            },
          },
        ],
      },
      null,
      2,
    );
  const lines = [
    "enum Palette {",
    "  static let blue500 = UIColor(resource: .blue500Light)",
    "  static let bone = Asset.Colors.Base.bone.color",
    "  static let system = Color(.red)",
    "  static let blue500Light = UIColor(red: 1, green: 0, blue: 0, alpha: 1)",
    "}",
  ];
  const files = {
    ...APPS.swift.files(lines),
    "App/Assets.xcassets/Blue500Light.colorset/Contents.json": colorset("0x33"),
    "App/Assets.xcassets/Base/Bone.colorset/Contents.json": colorset("0x44"),
    "App/Assets.xcassets/Red.colorset/Contents.json": colorset("0x55"),
  };
  const color = (value: string, index: number) => ({ light: { value, at: `App/Theme.swift:${index + 2}` } });

  it("reads Xcode's and SwiftGen's symbols as the asset's color, and `Color(.red)` as the system's", async () => {
    const { reading } = await read(files, {
      colors: {
        "Palette.blue500": color("#3366cc", 1),
        "Palette.bone": color("#4466cc", 2),
        "Palette.system": color("#5566cc", 3),
      },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["Palette.system"]);
  });

  it("reads a SwiftGen symbol in its folders, and refuses a constant mapped as the asset", async () => {
    const { reading } = await read(
      {
        ...APPS.swift.files([
          "enum Palette {",
          "  static let warm = Asset.Colors.Warm.bone.color",
          "  static let any = Asset.Colors.bone.color",
          "  static let Bone = UIColor(red: 1, green: 0, blue: 0, alpha: 1)",
          "  static let fake = UIColor(resource: .bone)",
          "  static let deep = Asset.Colors.Cool.leaf.color",
          "  static let invented = UIColor(resource: .fake)",
          "}",
        ]),
        "App/Cool/Assets.xcassets/Warm/Leaf.colorset/Contents.json": colorset("0x55"),
        "App/Assets.xcassets/Warm/Bone.colorset/Contents.json": colorset("0x33"),
        "App/Assets.xcassets/Bone.colorset/Contents.json": colorset("0x44"),
      },
      {
        colors: {
          "Palette.warm": color("#3366cc", 1),
          // The one in no folder.
          "Palette.any": color("#4466cc", 2),
          // In the folder's own folder, not the one it names.
          "Palette.deep": color("#5566cc", 5),
          // A name the map gives an asset isn't the asset's.
          'Color("Fake")': {
            light: { value: "#4466cc", at: "App/Assets.xcassets/Bone.colorset/Contents.json:3" },
          },
          "Palette.invented": color("#4466cc", 6),
          // The code's own constant of the name, confirmed as itself, not as the asset.
          'Color("Bone")': color("#ff0000", 3),
          "Palette.fake": color("#ff0000", 4),
        },
      },
    );
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual([
      "Palette.deep",
      "Palette.invented",
      "Palette.fake",
    ]);
  });

  it("reads only the symbol generated for the name, and the asset as its catalog gives it", async () => {
    const { reading } = await read(
      {
        ...APPS.swift.files([
          "enum Palette {",
          "  static let original = UIColor(resource: .bone)",
          "  static let faded = original.withAlphaComponent(0.5)",
          "  static let again = UIColor(resource: .bone)",
          "  static let misspelled = UIColor(resource: .b_one)",
          "}",
        ]),
        "App/Assets.xcassets/Bone.colorset/Contents.json": colorset("0x44"),
      },
      {
        colors: {
          "Palette.original": color("#4466cc", 1),
          "Palette.faded": color("#4466cc80", 2),
          "Palette.again": color("#4466cc", 3),
          "Palette.misspelled": color("#4466cc", 4),
        },
      },
    );
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["Palette.misspelled"]);
  });

  it("doesn't take an asset's light for its dark through a name given only its light", async () => {
    const withDark = JSON.stringify(
      {
        colors: [
          {
            idiom: "universal",
            color: { components: { red: "0x44", green: "0x66", blue: "0xCC", alpha: "1.000" } },
          },
          {
            idiom: "universal",
            appearances: [{ appearance: "luminosity", value: "dark" }],
            color: { components: { red: "0x11", green: "0x66", blue: "0xCC", alpha: "1.000" } },
          },
        ],
      },
      null,
      2,
    );
    const { reading } = await read(
      {
        ...APPS.swift.files([
          "enum Palette {",
          "  static let original = UIColor(resource: .bone)",
          "  static let again = original",
          "}",
        ]),
        "App/Assets.xcassets/Bone.colorset/Contents.json": withDark,
      },
      {
        colors: {
          "Palette.original": color("#4466cc", 1),
          "Palette.again": {
            light: { value: "#4466cc", at: "App/Theme.swift:4" },
            dark: { value: "#4466cc", at: "App/Theme.swift:4" },
          },
        },
      },
    );
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["Palette.again"]);
  });

  it("leaves a symbol of two assets unread, though they're one color", async () => {
    const { reading } = await read(
      {
        ...APPS.swift.files(["enum Palette {", "  static let bone = UIColor(resource: .bone)", "}"]),
        "App/Assets.xcassets/Base/Bone.colorset/Contents.json": colorset("0x44"),
        "App/Assets.xcassets/Warm/Bone.colorset/Contents.json": colorset("0x44"),
      },
      { colors: { "Palette.bone": color("#4466cc", 1) } },
    );
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["Palette.bone"]);
  });

  it("refuses another value than the asset's, though a constant of the symbol's name gives it", async () => {
    const { reading } = await read(files, {
      colors: { "Palette.blue500Light": color("#ff0000", 4), "Palette.blue500": color("#ff0000", 1) },
    });
    expect(reading.unconfirmed.map((u) => [u.reference, u.kind])).toEqual([
      ["Palette.blue500", "other-value"],
    ]);
  });
});

describe("agent map: many keys in a TypeScript file", () => {
  speedIt("tells each from a type quickly", async () => {
    const count = 6000;
    const lines = Array.from({ length: count }, (_, i) => `export const s${i} = [0, ${i}];`);
    const spacing = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`s${i}[1]`, { value: i, at: `src/theme.ts:${i + 2}` }]),
    );
    const started = performance.now();
    const { reading } = await read(APPS.js.files(lines), { spacing });
    expect(performance.now() - started).toBeLessThan(8000);
    expect(reading.confirmed).toBe(count);
  });
});

describe("agent map: many styles naming one family", () => {
  speedIt("follows the family's name once", async () => {
    const count = 3000;
    const files = {
      ...APPS.js.files([
        "import { fonts } from './fonts';",
        ...Array.from({ length: count }, (_, i) => `export const s${i} = { fontFamily: fonts.regular };`),
      ]),
      "src/fonts.ts": "export const fonts = { regular: 'Lato' };",
    };
    const textStyles = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`s${i}`, { family: "Lato", at: `src/theme.ts:${i + 3}` }]),
    );
    const started = performance.now();
    const { reading } = await read(files, { textStyles });
    expect(performance.now() - started).toBeLessThan(4000);
    expect(reading.confirmed).toBe(count);
  });
});

describe("agent map: many styles naming different families", () => {
  speedIt("looks for each name only in the files that write it", async () => {
    const count = 3000;
    const files = {
      ...APPS.js.files([
        "import { fonts } from './fonts';",
        ...Array.from({ length: count }, (_, i) => `export const s${i} = { fontFamily: fonts.f${i} };`),
      ]),
      "src/fonts.ts": `export const fonts = {\n${Array.from({ length: count }, (_, i) => `  f${i}: 'Lato',`).join("\n")}\n};`,
      ...Object.fromEntries(
        Array.from({ length: 200 }, (_, i) => [`src/screen${i}.ts`, "export const a = 1;\n".repeat(50)]),
      ),
    };
    const textStyles = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`s${i}`, { family: "Lato", at: `src/theme.ts:${i + 3}` }]),
    );
    const started = performance.now();
    const { reading } = await read(files, { textStyles });
    expect(performance.now() - started).toBeLessThan(4000);
    expect(reading.confirmed).toBe(count);
  });
});

describe("agent map: palette cases at scale", () => {
  speedIt(
    "reads thousands of cases after thousands of other scopes quickly, in files taken in turn",
    async () => {
      const { colorValue } = await import("../../src/scan/map/read-colors.js");
      const count = 4000;
      const code = [
        ...Array.from({ length: count }, (_, i) => `struct S${i} { let a = 1 }`),
        "enum ColorStudio: String {",
        ...Array.from({ length: count }, (_, i) => `  case c${i} = "abcdef"`),
        "}",
      ].join("\n");
      const spansOf = (text: string) =>
        [...text.matchAll(/"abcdef"/g)].map((m) => ({ start: m.index, end: m.index + 8 }));
      // Entries alternate between two files.
      const other = code.replace("ColorStudio", "OtherColors");
      const [spans, otherSpans] = [spansOf(code), spansOf(other)];
      const started = performance.now();
      spans.forEach((span, i) => {
        expect(colorValue("App/Theme.swift", code, span, "light")).toBeDefined();
        expect(colorValue("App/Other.swift", other, otherSpans[i] ?? span, "light")).toBeDefined();
      });
      expect(performance.now() - started).toBeLessThan(2000);
    },
  );
});

describe("agent map: what a text style built on another doesn't write", () => {
  it("is left out, not taken as the platform's font or a regular weight", async () => {
    const { tokens } = await read(
      {
        "package.json": '{ "dependencies": { "react-native": "0.76.0" } }',
        "src/S.tsx": 'import { View } from "react-native";\nexport function S() { return <View />; }',
        "src/type.ts": [
          "const base = { fontFamily: 'Inter', fontWeight: '700' };",
          "export const type = {",
          "  body: { ...base, fontSize: 16 },",
          "};",
        ].join("\n"),
      },
      { textStyles: { "type.body": { family: "system", size: 16, weight: "regular", at: "src/type.ts:3" } } },
    );
    expect(tokens?.typeStyles.find((s) => s.reference === "type.body")).toMatchObject({
      family: "",
      size: 16,
      inherits: ["family", "weight"],
    });
  });
});

describe("agent map: an entry not in the map's shape", () => {
  it("is left out with why, and the rest of the map is still checked", async () => {
    const { reading, tokens } = await read(
      { "App/Theme.swift": SWIFT_THEME },
      {
        colors: {
          "Theme.accent": { light: { value: "#3366cc", at: "App/Theme.swift:5" } },
          "Theme.broken": { dark: { value: "#000000", at: "App/Theme.swift:4" } },
        },
        themes: { Night: { "Theme.surface": { dark: { value: "#121212", at: "App/Theme.swift:4" } } } },
      },
    );
    expect(reading.unconfirmed.map((u) => [u.reference, u.kind, u.at])).toEqual([
      ["Theme.broken", "invalid-entry", "App/Theme.swift:4"],
      ["Night: Theme.surface", "invalid-entry", "App/Theme.swift:4"],
    ]);
    expect(tokens?.colors.find((c) => c.reference === "Theme.accent")?.light).toBe("#3366cc");
  });

  it("refuses a map whose section isn't a record of entries", async () => {
    const scan = await scanRepo(await tempDir({ "App/Theme.swift": SWIFT_THEME }));
    await expect(applyMap(scan, { version: 1, colors: [{}] })).rejects.toThrow(/expected shape/);
    await expect(applyMap(scan, { version: 1, themes: [{}] })).rejects.toThrow(/expected shape/);
  });

  it("still leads its kind when every entry in it is malformed", async () => {
    const { tokens } = await read(
      { "App/Theme.swift": SWIFT_THEME },
      { colors: { "Theme.tint": { dark: { value: "#3366cc", at: "App/Theme.swift:5" } } } },
    );
    // Not Designlane's own colors in place of the map's: the map gave colors, none of which the code bears out.
    expect(tokens?.colors.filter((c) => c.kind !== "inline")).toEqual([]);
  });
});

describe("agent map: a text style from the app's own font helper", () => {
  it("leaves out the family and weight a helper may give, however it's qualified", async () => {
    const lines = [
      "enum Type {",
      "  static let a = StyleGuide.Font.inter(size: 14)",
      "  static let b = fonts.inter(size: 14)",
      "  static let c = Font.system(size: 14)",
      "  static let d = Font.title.lowercaseSmallCaps()",
      "  static let e = Font.body.uppercaseSmallCaps().weight(.bold)",
      "  static let f = SwiftUI.Font.body.lowercaseSmallCaps()",
      "}",
    ];
    const style = { family: "system", size: 14, weight: "regular" } as const;
    const { tokens } = await read(APPS.swift.files(lines), {
      textStyles: {
        "Type.a": { ...style, at: "App/Theme.swift:3" },
        "Type.b": { ...style, at: "App/Theme.swift:4" },
        "Type.c": { ...style, at: "App/Theme.swift:5" },
        // A platform style's modifiers are the platform's: its family is the system's.
        "Type.d": { family: "system", at: "App/Theme.swift:6" },
        "Type.e": { family: "system", weight: "bold", at: "App/Theme.swift:7" },
        "Type.f": { family: "system", at: "App/Theme.swift:8" },
      },
    });
    const of = (reference: string) => tokens?.typeStyles.find((s) => s.reference === reference);
    expect([of("Type.a")?.inherits, of("Type.b")?.inherits, of("Type.c")?.inherits]).toEqual([
      ["family", "weight"],
      ["family", "weight"],
      undefined,
    ]);
    expect([of("Type.d")?.family, of("Type.e")?.family, of("Type.f")?.family]).toEqual([
      "System",
      "System",
      "System",
    ]);
  });

  it("keeps a bare size, and leaves out the family and weight given elsewhere", async () => {
    const { tokens } = await read(APPS.swift.files(["enum Type {", "  static let title = 28", "}"]), {
      textStyles: { "Type.title": { family: "Inter", size: 28, weight: "bold", at: "App/Theme.swift:3" } },
    });
    expect(tokens?.typeStyles.find((s) => s.reference === "Type.title")).toMatchObject({
      family: "",
      size: 28,
      inherits: ["family", "weight"],
    });
  });

  it("is only Swift's: a Kotlin call around a style isn't one", async () => {
    const lines = ["object Type {", "  val body = kotlin.requireNotNull(TextStyle(fontSize = 14.sp))", "}"];
    const { tokens } = await read(APPS.kotlin.files(lines), {
      textStyles: {
        "Type.body": { family: "system", size: 14, weight: "regular", at: "app/src/main/java/a/Theme.kt:3" },
      },
    });
    expect(tokens?.typeStyles.find((s) => s.reference === "Type.body")).toMatchObject({ family: "System" });
    expect(tokens?.typeStyles.find((s) => s.reference === "Type.body")?.inherits).toBeUndefined();
  });
});

describe("agent map: where a value is written", () => {
  it("is the line its text starts on, which may be below the map's", async () => {
    const lines = ["enum Type {", '  static let body = Font.custom("Inter",', "    size: 17)", "}"];
    const { tokens } = await read(APPS.swift.files(lines), {
      textStyles: { "Type.body": { family: "Inter", size: 17, at: "App/Theme.swift:3" } },
    });
    const body = tokens?.typeStyles.find((s) => s.reference === "Type.body");
    expect([body?.locations?.fontFamily?.line, body?.locations?.fontSize?.line]).toEqual([3, 4]);
  });
});

describe("agent map: many entries in one file", () => {
  speedIt("finds each value's line quickly", async () => {
    const count = 15000;
    const lines = [
      "enum P {",
      ...Array.from({ length: count }, (_, i) => `  static let c${i} = "#3366cc"`),
      "}",
    ];
    const colors = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `P.c${i}`,
        { light: { value: "#3366cc", at: `App/Theme.swift:${i + 3}` } },
      ]),
    );
    const started = performance.now();
    const { reading } = await read(APPS.swift.files(lines), { colors });
    expect(performance.now() - started).toBeLessThan(8000);
    expect(reading.confirmed).toBe(count);
  });
});

describe("agent map: tokens Designlane read that the map leaves out", () => {
  it("lists each named one the map gives neither by its reference nor at its place, with where", async () => {
    const { reading } = await read(
      {
        "App/Theme.swift": [
          "import SwiftUI",
          "extension Color {",
          "  static let brand = Color(hex: 0x3366CC)",
          "  static let surface = Color(hex: 0xFFFFFF)",
          "  static let muted = Color(hex: 0x999999)",
          "}",
          'struct S: View { var body: some View { Text("a").foregroundColor(.brand).background(.surface).tint(.muted) } }',
        ].join("\n"),
      },
      {
        colors: {
          // By its reference, and at its place under another name.
          "Color.brand": { light: { value: "#3366cc", at: "App/Theme.swift:3" } },
          "Theme.surface": { light: { value: "#ffffff", at: "App/Theme.swift:4" } },
        },
      },
    );
    expect(reading.unlisted).toEqual([
      { kind: "color", reference: "Color.muted", at: "App/Theme.swift:5", value: "#999999" },
    ]);
  });
});

describe("agent map: unlisted tokens on a shared line, or in a theme", () => {
  it("lists each of a line's tokens the map doesn't give, and another theme's", async () => {
    const { reading } = await read(
      {
        "App/Theme.swift": [
          "import SwiftUI",
          "extension Color { static let brand = Color(hex: 0x3366CC); static let muted = Color(hex: 0x999999) }",
          'struct S: View { var body: some View { Text("a").foregroundColor(.brand).tint(.muted) } }',
        ].join("\n"),
      },
      { colors: { "Color.brand": { light: { value: "#3366cc", at: "App/Theme.swift:2" } } } },
    );
    expect(reading.unlisted.map((u) => u.reference)).toEqual(["Color.muted"]);
  });

  it("lists another theme's colors the map doesn't give, by the theme's name", async () => {
    const set = (name: string, scheme: string, tint: string) =>
      [
        `public struct ${name}: ColorSet {`,
        `  public var scheme: ColorScheme = .${scheme}`,
        `  public var tintColor: Color = ${tint}`,
        "  public init() {}",
        "}",
      ].join("\n");
    const { reading } = await read(
      {
        "App/ColorSet.swift": [
          "import SwiftUI",
          "public protocol ColorSet {",
          "  var scheme: ColorScheme { get }",
          "  var tintColor: Color { get set }",
          "}",
          set("OceanDark", "dark", ".init(hex: 0x101523)"),
          set("OceanLight", "light", ".init(hex: 0xBB3BE2)"),
          set("DesertDark", "dark", ".init(hex: 0x433744)"),
          set("DesertLight", "light", ".init(hex: 0xDF915E)"),
          'struct S: View { var body: some View { Text("a") } }',
        ].join("\n"),
      },
      { colors: { "ColorSet.tintColor": { light: { value: "#bb3be2", at: "App/ColorSet.swift:13" } } } },
    );
    expect(reading.unlisted.map((u) => u.reference)).toContain("Desert: ColorSet.tintColor");
    expect(reading.unlisted.map((u) => u.reference)).not.toContain("ColorSet.tintColor");
  });

  it("lists a color written as another's name at its own line", async () => {
    const lines = [
      "const palette = { blue: '#3366cc' };",
      "export const colors = {",
      "  link: palette.blue,",
      "};",
    ];
    const { reading } = await read(APPS.js.files(lines), { colors: {} });
    expect(reading.unlisted.find((u) => u.reference === "colors.link")?.at).toBe("src/theme.ts:4");
  });

  it("doesn't list a style the map gives at its first line, above its parts", async () => {
    const lines = [
      "export const typography = {",
      "  body: {",
      "    fontSize: 16,",
      "    fontFamily: 'Inter',",
      "  },",
      "};",
    ];
    const { reading } = await read(APPS.js.files(lines), {
      textStyles: { body: { family: "Inter", size: 16, at: "src/theme.ts:3" } },
    });
    expect(reading.unlisted.map((u) => u.reference)).not.toContain("typography.body");
  });

  it("lists another style of the same last name, and a style at where it writes its size's name", async () => {
    const lines = [
      "const size = 16;",
      "export const typography = {",
      "  body: { fontSize: size, fontFamily: 'Inter' },",
      "};",
      "export const compact = {",
      "  body: { fontSize: 12, fontFamily: 'Inter' },",
      "};",
    ];
    const { reading } = await read(APPS.js.files(lines), {
      textStyles: { "typography.body": { family: "Inter", size: 16, at: "src/theme.ts:4" } },
    });
    expect(reading.unlisted.filter((u) => u.kind === "textStyle").map((u) => [u.reference, u.at])).toEqual([
      ["compact.body", "src/theme.ts:7"],
    ]);
    const unread = await read(APPS.js.files(lines), { textStyles: {} });
    expect(unread.reading.unlisted.find((u) => u.reference === "typography.body")?.at).toBe("src/theme.ts:4");
  });

  it("doesn't list a color the map gives at its declaration, though another's name reaches it", async () => {
    const lines = [
      "const palette = {",
      "  blue: '#3366cc',",
      "};",
      "export const colors = { link: palette.blue };",
    ];
    const { reading } = await read(APPS.js.files(lines), {
      colors: { blue: { light: { value: "#3366cc", at: "src/theme.ts:3" } } },
    });
    expect(reading.unlisted.map((u) => u.reference)).not.toContain("palette.blue");
  });

  it("doesn't list a style the map gives by its bracketed name", async () => {
    const lines = ["export const typography = {", "  'body-large': {", "    fontSize: 18,", "  },", "};"];
    const { reading } = await read(APPS.js.files(lines), {
      textStyles: { "body-large": { size: 18, at: "src/theme.ts:3" } },
    });
    expect(reading.unlisted.filter((u) => u.kind === "textStyle")).toEqual([]);
    const quoted = await read(APPS.js.files(lines), {
      textStyles: { "typography['body-large']": { size: 18, at: "src/theme.ts:3" } },
    });
    expect(quoted.reading.unlisted.filter((u) => u.kind === "textStyle")).toEqual([]);
  });

  it("doesn't list a color the map gives by another spelling of its name", async () => {
    const lines = ["export const colors = { 'brand: blue': '#3366cc', 'brand-red': '#cc3333' };"];
    const { reading } = await read(APPS.js.files(lines), {
      colors: { "colors['brand: blue']": { light: { value: "#3366cc", at: "src/theme.ts:2" } } },
    });
    expect(reading.unlisted.map((u) => u.value)).toEqual(["#cc3333"]);
  });

  it("tells a name with a dot from a path", async () => {
    const lines = [
      "export const typography = {",
      "  'body.large': { fontSize: 18 },",
      "  body: { large: { fontSize: 20 } },",
      "};",
    ];
    const { reading } = await read(APPS.js.files(lines), {
      textStyles: { "typography['body.large']": { size: 18, at: "src/theme.ts:3" } },
    });
    expect(reading.unlisted.filter((u) => u.kind === "textStyle").map((u) => u.value)).toEqual(["20"]);
  });

  it("gives a style's value without the parts it inherits", async () => {
    const lines = ["export const typography = {", "  body: { fontSize: 16 },", "};"];
    const { reading } = await read(APPS.js.files(lines), { textStyles: {} });
    expect(reading.unlisted.find((u) => u.reference === "typography.body")?.value).toBe("16");
  });

  it("doesn't list a theme's dark the map gives", async () => {
    const { reading } = await read(
      { "App/Theme.swift": SWIFT_THEME },
      {
        themes: {
          Night: {
            "Theme.surface": {
              light: { value: "#ffffff", at: "App/Theme.swift:3" },
              dark: { value: "#121212", at: "App/Theme.swift:4" },
            },
          },
        },
      },
    );
    expect(reading.unlisted.map((u) => u.reference)).not.toContain("Theme.surfaceDark");
  });
});

describe("agent map: an array's element", () => {
  it("is only a number written whole, not one in an object", async () => {
    const { reading } = await read(APPS.js.files(["export const space = [0, { size: 4 }, 8];"]), {
      spacing: {
        "space[1]": { value: 4, at: "src/theme.ts:2" },
        "space[2]": { value: 8, at: "src/theme.ts:2" },
      },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["space[1]"]);
    const regex = await read(APPS.js.files(["export const space = [/a,b/, 4, 8];"]), {
      spacing: { "space[2]": { value: 4, at: "src/theme.ts:2" } },
    });
    expect(regex.reading.unconfirmed.map((u) => u.reference)).toEqual(["space[2]"]);
    // A template nesting another: `${`a,b`}`, written in two parts for no placeholder here.
    const nested = ["export const space = [`$", "{`a,b`}`, 4, 8];"].join("");
    const template = await read(APPS.js.files([nested]), {
      spacing: { "space[2]": { value: 4, at: "src/theme.ts:2" } },
    });
    expect(template.reading.unconfirmed.map((u) => u.reference)).toEqual(["space[2]"]);
    for (const value of [
      "[0, 4][1]",
      "[0, 4].slice(1)[0]",
      "[0, 4]\n[1]",
      `[0, 4]\n/* ${"x".repeat(220)} */\n[1]`,
    ]) {
      const { reading: subscripted } = await read(APPS.js.files([`export const space = ${value};`]), {
        spacing: { "space[0]": { value: 0, at: "src/theme.ts:2" } },
      });
      expect(subscripted.unconfirmed.map((u) => u.reference)).toEqual(["space[0]"]);
    }
  });

  it("isn't a numeric key of an object that's another element", async () => {
    const { reading } = await read(APPS.js.files(["export const space = [0, { 1: 4 }, 8];"]), {
      spacing: { "space[1]": { value: 4, at: "src/theme.ts:2" } },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["space[1]"]);
    for (const value of [
      "{ 1: 4 }?.[1]",
      "[0, 4]\n?.[1]",
      "{ 1: 4 } && { 2: 8 }",
      "{ 1: 4 } as const && { 1: 8 }",
      "{ 1: 4 } satisfies Scale && { 1: 8 }",
      "{ 1: 4 } as Record<number, number> && other as Record<number, number>",
    ]) {
      const chained = await read(APPS.js.files([`export const space = ${value};`]), {
        spacing: { "space[1]": { value: 4, at: "src/theme.ts:2" } },
      });
      expect(chained.reading.unconfirmed.map((u) => u.reference)).toEqual(["space[1]"]);
    }
    const subscripted = await read(APPS.js.files(["export const space = { 1: 4 }[1];"]), {
      spacing: { "space[1]": { value: 4, at: "src/theme.ts:2" } },
    });
    expect(subscripted.reading.unconfirmed.map((u) => u.reference)).toEqual(["space[1]"]);
    const unended = await read(APPS.js.files(["export const spacing = { 1: 4 }", "export const other = 1"]), {
      spacing: { "spacing[1]": { value: 4, at: "src/theme.ts:2" } },
    });
    expect(unended.reading.unconfirmed).toEqual([]);
    for (const type of [
      "as const",
      "satisfies Record<number, number>",
      "as Scale",
      "as Record<string, Scale<1>>",
    ]) {
      const typed = await read(APPS.js.files([`export const spacing = { 1: 4 } ${type};`]), {
        spacing: { "spacing[1]": { value: 4, at: "src/theme.ts:2" } },
      });
      expect(typed.reading.unconfirmed).toEqual([]);
    }
    const decimal = await read(APPS.js.files(["export const spacing = { '1.0': 4, 1: 8 };"]), {
      spacing: { "spacing[1.0]": { value: 4, at: "src/theme.ts:2" } },
    });
    expect(decimal.reading.unconfirmed.map((u) => u.reference)).toEqual(["spacing[1.0]"]);
    const declared = await read(APPS.js.files(["export const spacing = { 1.0: 4 };"]), {
      spacing: {
        "spacing['1.0']": { value: 4, at: "src/theme.ts:2" },
        "spacing[1]": { value: 4, at: "src/theme.ts:2" },
      },
    });
    expect(declared.reading.unconfirmed.map((u) => u.reference)).toEqual(["spacing['1.0']"]);
    const repeated = await read(APPS.js.files(["export const spacing = { 1: 4, 2: 8 };"]), {
      spacing: { "spacing[1][1]": { value: 4, at: "src/theme.ts:2" } },
    });
    expect(repeated.reading.unconfirmed.map((u) => u.reference)).toEqual(["spacing[1][1]"]);
    for (const value of ['["1: 4,"]', '[...base, "1: 4,"]']) {
      const missing = await read(APPS.js.files([`export const space = ${value};`]), {
        spacing: { "space[1]": { value: 4, at: "src/theme.ts:2" } },
      });
      expect(missing.reading.unconfirmed.map((u) => u.reference)).toEqual(["space[1]"]);
    }
    const destructured = await read(
      APPS.js.files([
        "const supplied = { spacing: { 1: 8 } };",
        "const { spacing = { 1: 4, 2: 6 } } = supplied;",
      ]),
      { spacing: { "spacing[1]": { value: 4, at: "src/theme.ts:3" } } },
    );
    expect(destructured.reading.unconfirmed.map((u) => u.reference)).toEqual(["spacing[1]"]);
    const multiline = await read(
      APPS.js.files(["const {", "  spacing = { 1: 4 }", "} = { spacing: { 1: 8 } };"]),
      { spacing: { "spacing[1]": { value: 4, at: "src/theme.ts:3" } } },
    );
    expect(multiline.reading.unconfirmed.map((u) => u.reference)).toEqual(["spacing[1]"]);
    for (const pattern of [
      ["const [", "  spacing = { 1: 4 }", "] = [{ 1: 8 }];"],
      ["const { outer: {", "  spacing = { 1: 4 }", "} } = supplied;"],
      ["const {", "  spacing = [0, 4]", "} = { spacing: [0, 8] };"],
    ]) {
      const nested = await read(APPS.js.files(pattern), {
        spacing: { "spacing[1]": { value: 4, at: "src/theme.ts:3" } },
      });
      expect(nested.reading.unconfirmed.map((u) => u.reference)).toEqual(["spacing[1]"]);
    }
    for (const type of [
      "type Theme = {",
      "interface Theme {",
      "type Theme = Record<string, unknown> & {",
      "type Theme = ({",
      "export const theme: {",
      "type Theme = { mode: string } & {",
      "type Theme = { mode: string } | {",
      'type Theme = Omit<{ mode: string }, "mode"> & {',
      'type Theme = { mode: "{" } & {',
    ]) {
      const typed = await read(
        APPS.js.files([
          type,
          "  spacing: [0, 4];",
          "  sizes: { 1: 4 };",
          "};",
          "export const spacing = [0, 8];",
        ]),
        {
          spacing: {
            "spacing[1]": { value: 4, at: "src/theme.ts:3" },
            "sizes[1]": { value: 4, at: "src/theme.ts:4" },
          },
        },
      );
      expect(typed.reading.unconfirmed.map((u) => u.reference)).toEqual(["spacing[1]", "sizes[1]"]);
    }
    for (const before of ["const identity = <T,>(x: T) => x;", "const one = <number>1;"]) {
      const generic = await read(
        APPS.js.files([
          before,
          "type Theme = {",
          "  spacing: [0, 4];",
          "};",
          "export const spacing = [0, 8];",
        ]),
        { spacing: { "spacing[1]": { value: 4, at: "src/theme.ts:4" } } },
      );
      expect(generic.reading.unconfirmed.map((u) => u.reference)).toEqual(["spacing[1]"]);
    }
    const regex = await read(APPS.js.files(["export const pattern = /const spacing = { 1: 4, 2: 8 };/;"]), {
      spacing: { "spacing[1]": { value: 4, at: "src/theme.ts:2" } },
    });
    expect(regex.reading.unconfirmed.map((u) => u.reference)).toEqual(["spacing[1]"]);
    const deep = await read(
      APPS.js.files([
        `export const sum = ${Array(6000).fill("1").join(" + ")};`,
        "export const spacing = [0, 4];",
      ]),
      { spacing: { "spacing[1]": { value: 4, at: "src/theme.ts:3" } } },
    );
    expect(deep.reading.unconfirmed).toEqual([]);
    // Syntax nested past TypeScript's stack: nothing in the file is read as a value, rather than the check failing.
    const { outsideValues } = await import("../../src/scan/map/read-js-source.js");
    const deeplyNested = `const x = ${"(".repeat(5000)}0${")".repeat(5000)};\nconst spacing = [0, 4];`;
    expect(outsideValues("src/theme.ts", deeplyNested, deeplyNested.indexOf("[0, 4]"))).toBe(true);
    const jsx = await read(
      {
        ...APPS.js.files([]),
        "src/page.tsx": "export const page = <div>const spacing = [0, 4];</div>;",
      },
      { spacing: { "spacing[1]": { value: 4, at: "src/page.tsx:1" } } },
    );
    expect(jsx.reading.unconfirmed.map((u) => u.reference)).toEqual(["spacing[1]"]);
    const attribute = await read(
      {
        ...APPS.js.files([]),
        "src/page.tsx": 'export const page = <div title="\nconst spacing = [0, 4];\n" />;',
      },
      { spacing: { "spacing[1]": { value: 4, at: "src/page.tsx:2" } } },
    );
    expect(attribute.reading.unconfirmed.map((u) => u.reference)).toEqual(["spacing[1]"]);
    const afterInterface = await read(
      APPS.js.files([
        "interface State {",
        "  dark: boolean",
        "}",
        "",
        "export const spacing = {",
        "  1: 4,",
        "}",
      ]),
      { spacing: { "spacing[1]": { value: 4, at: "src/theme.ts:7" } } },
    );
    expect(afterInterface.reading.unconfirmed).toEqual([]);
    const keyed = await read(APPS.js.files(["export const spacing = { 1: 4, 2: 8 };"]), {
      spacing: { "spacing[1]": { value: 4, at: "src/theme.ts:2" } },
    });
    expect(keyed.reading.unconfirmed).toEqual([]);
  });

  speedIt("reads a numeric key past a long comment quickly", async () => {
    const started = performance.now();
    const commented = await read(
      APPS.js.files([`export const spacing = { 1: 4 } /* ${" ".repeat(64000)} */ + other;`]),
      { spacing: { "spacing[1]": { value: 4, at: "src/theme.ts:2" } } },
    );
    expect(commented.reading.unconfirmed.map((u) => u.reference)).toEqual(["spacing[1]"]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("checks a fractional key's object too, and a ternary's branch isn't one", async () => {
    const { reading } = await read(APPS.js.files(["export const space = [0, { 0.5: 4 }, 8];"]), {
      spacing: { "space[0.5]": { value: 4, at: "src/theme.ts:2" } },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["space[0.5]"]);
    const ternary = await read(
      APPS.js.files(["const other = { 1: 99 };", "export const spacing = flag ? other : {", "  1: 4,", "};"]),
      { spacing: { "other[1]": { value: 4, at: "src/theme.ts:4" } } },
    );
    expect(ternary.reading.unconfirmed.map((u) => u.reference)).toEqual(["other[1]"]);
  });

  it("checks a quoted key's object, a color's too, and reads one of a typed object", async () => {
    const { reading } = await read(
      APPS.js.files([
        "export const space = [0, { 1: 4 }, 8];",
        "export const colors = [0, { 1: '#112233' }];",
        "export const sizes: Record<string, number> = { 1: 4 };",
      ]),
      {
        spacing: {
          "space['1']": { value: 4, at: "src/theme.ts:2" },
          "sizes[1]": { value: 4, at: "src/theme.ts:4" },
        },
        colors: { "colors[1]": { light: { value: "#112233", at: "src/theme.ts:3" } } },
      },
    );
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["colors[1]", "space['1']"]);
    const nested = await read(APPS.js.files(["const unrelated = { 1: 4, 2: '#112233' };"]), {
      spacing: { "theme['spacing']['1']": { value: 4, at: "src/theme.ts:2" } },
      colors: { "theme['colors']['2']": { light: { value: "#112233", at: "src/theme.ts:2" } } },
    });
    expect(nested.reading.unconfirmed.length).toBe(2);
    const near = await read(
      APPS.js.files([
        "export const unrelated = {",
        "  10: 4,",
        "  20: '#112233',",
        "};",
        "export const boxed = { 1: { size: 4 }, 0.5: { size: 8 } };",
      ]),
      {
        spacing: {
          "spacing[1]": { value: 4, at: "src/theme.ts:3" },
          "boxed[1]": { value: 4, at: "src/theme.ts:6" },
          "boxed['1']": { value: 4, at: "src/theme.ts:6" },
          "boxed[0.5]": { value: 8, at: "src/theme.ts:6" },
        },
        colors: { "colors[2]": { light: { value: "#112233", at: "src/theme.ts:4" } } },
      },
    );
    expect(near.reading.unconfirmed.length).toBe(5);
  });

  it("isn't read again from a key that's the index", async () => {
    const { reading } = await read(APPS.js.files(["export const spacing = {", "  1: [4, 8],", "};"]), {
      spacing: { "spacing[1]": { value: 8, at: "src/theme.ts:3" } },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["spacing[1]"]);
  });
});

describe("agent map: Android dimensions and arrays", () => {
  const files = (styles: string[]) => ({
    "app/src/main/java/a/Main.kt":
      'import androidx.compose.runtime.Composable\n@Composable fun S() { Text("a") }',
    "app/src/main/res/values/styles.xml": ["<resources>", ...styles, "</resources>"].join("\n"),
    "app/src/main/res/values/dimens.xml": [
      "<resources>",
      '  <dimen name="text_large">22sp</dimen>',
      "</resources>",
    ].join("\n"),
  });

  it("reads a size through `@dimen/` from its own module before another's", async () => {
    const { reading } = await read(
      {
        ...files([
          '  <style name="Title">',
          '    <item name="android:textSize">@dimen/title</item>',
          "  </style>",
        ]),
        "app/src/main/res/values/dimens.xml": '<resources>\n  <dimen name="title">22sp</dimen>\n</resources>',
        "other/src/main/res/values/dimens.xml":
          '<resources>\n  <dimen name="title">99sp</dimen>\n</resources>',
      },
      { textStyles: { "@style/Title": { size: 22, at: "app/src/main/res/values/styles.xml:2" } } },
    );
    expect(reading.unconfirmed).toEqual([]);
  });

  it("reads an item with other attributes, and leaves a weight it can't read unconfirmed", async () => {
    const style = (items: string[]) =>
      files([
        '  <style name="Title">',
        '    <item name="android:textSize">22sp</item>',
        ...items,
        "  </style>",
      ]);
    const map = (weight: string) => ({
      textStyles: { "@style/Title": { size: 22, weight, at: "app/src/main/res/values/styles.xml:2" } },
    });
    const targeted = await read(
      style(['    <item name="android:textFontWeight" tools:targetApi="28">700</item>']),
      map("regular"),
    );
    expect(targeted.reading.unconfirmed.map((u) => u.kind)).toEqual(["other-value"]);
    for (const items of [
      [
        '    <item name="android:textStyle">bold</item>',
        '    <item name="android:textFontWeight">@integer/w</item>',
      ],
      [
        '    <item name="android:textFontWeight">@integer/w</item>',
        '    <item name="android:textStyle">bold</item>',
      ],
    ]) {
      const { tokens } = await read(style(items), map("bold"));
      expect(tokens?.typeStyles.find((s) => s.reference === "@style/Title")?.inherits).toContain("weight");
    }
  });

  it("follows a dimension given as another's, and takes no other module's for one it can't read", async () => {
    const style = files([
      '  <style name="Title">',
      '    <item name="android:textSize">@dimen/title</item>',
      "  </style>",
    ]);
    const local = (value: string) => ({
      ...style,
      "app/src/main/res/values/dimens.xml": `<resources>\n  <dimen name="title">${value}</dimen>\n  <dimen name="actual">30sp</dimen>\n</resources>`,
      "other/src/main/res/values/dimens.xml": '<resources>\n  <dimen name="title">22sp</dimen>\n</resources>',
    });
    const map = (size: number) => ({
      textStyles: { "@style/Title": { size, at: "app/src/main/res/values/styles.xml:2" } },
    });
    expect((await read(local("@dimen/actual"), map(30))).reading.unconfirmed).toEqual([]);
    expect((await read(local("@dimen/actual"), map(22))).reading.unconfirmed.map((u) => u.kind)).toEqual([
      "other-value",
    ]);
    expect((await read(local("?attr/size"), map(22))).reading.unconfirmed.length).toBe(1);
  });

  it("takes a local dimension however it's written, before another module's", async () => {
    const style = files([
      '  <style name="Title">',
      '    <item name="android:textSize">@dimen/title</item>',
      "  </style>",
    ]);
    for (const local of [
      "<item name=\"title\" type='dimen'>30sp</item>",
      "<dimen name='title'>30sp</dimen>",
      '<dimen name = "title">\n    30sp\n  </dimen>',
      '<dimen\n    name="title">30sp</dimen>',
      '<item\n    name="title"\n    type="dimen">30sp</item>',
    ]) {
      const { reading } = await read(
        {
          ...style,
          "app/src/main/res/values/dimens.xml": `<resources>\n  ${local}\n</resources>`,
          "other/src/main/res/values/dimens.xml":
            '<resources>\n  <dimen name="title">22sp</dimen>\n</resources>',
        },
        { textStyles: { "@style/Title": { size: 22, at: "app/src/main/res/values/styles.xml:2" } } },
      );
      expect(reading.unconfirmed.length).toBe(1);
    }
  });

  it("reads a dimension from the main resources, not a build variant's", async () => {
    const style = [
      '  <style name="Title">',
      '    <item name="android:textSize">@dimen/title</item>',
      "  </style>",
    ];
    const debug = {
      "app/src/debug/res/values/dimens.xml": '<resources>\n  <dimen name="title">30sp</dimen>\n</resources>',
    };
    const map = { textStyles: { "@style/Title": { size: 22, at: "app/src/main/res/values/styles.xml:2" } } };
    const sameFile = await read(
      { ...files([...style, '  <dimen name="title">22sp</dimen>']), ...debug },
      map,
    );
    expect(sameFile.reading.unconfirmed).toEqual([]);
    const sibling = await read(
      {
        ...files(style),
        "app/src/main/res/values/dimens.xml": '<resources>\n  <dimen name="title">22sp</dimen>\n</resources>',
        ...debug,
      },
      map,
    );
    expect(sibling.reading.unconfirmed).toEqual([]);
    // A module at the repo's root, its variant's dimension the only one there.
    const root = await read(
      {
        "src/main/java/a/Main.kt":
          'import androidx.compose.runtime.Composable\n@Composable fun S() { Text("a") }',
        "src/main/res/values/styles.xml": ["<resources>", ...style, "</resources>"].join("\n"),
        "src/debug/res/values/dimens.xml": '<resources>\n  <dimen name="title">30sp</dimen>\n</resources>',
        "lib/src/main/res/values/dimens.xml": '<resources>\n  <dimen name="title">22sp</dimen>\n</resources>',
      },
      { textStyles: { "@style/Title": { size: 30, at: "src/main/res/values/styles.xml:2" } } },
    );
    expect(root.reading.unconfirmed.length).toBe(1);
  });

  it("follows a dimension's alias from the style's own module first", async () => {
    const { reading } = await read(
      {
        ...files([
          '  <style name="Title">',
          '    <item name="android:textSize">@dimen/title</item>',
          "  </style>",
        ]),
        "app/src/main/res/values/dimens.xml":
          '<resources>\n  <dimen name="actual">30sp</dimen>\n</resources>',
        "lib/src/main/res/values/dimens.xml":
          '<resources>\n  <dimen name="title">@dimen/actual</dimen>\n  <dimen name="actual">22sp</dimen>\n</resources>',
      },
      { textStyles: { "@style/Title": { size: 22, at: "app/src/main/res/values/styles.xml:2" } } },
    );
    expect(reading.unconfirmed.length).toBe(1);
  });

  it("reads attributes with spaces around their `=`", async () => {
    const { reading } = await read(
      files([
        '  <style name = "Title" parent = "Base">',
        '    <item name = "android:textSize">22sp</item>',
        '    <item name = "android:textStyle">bold</item>',
        "  </style>",
      ]),
      {
        textStyles: {
          "@style/Title": { size: 22, weight: "regular", at: "app/src/main/res/values/styles.xml:2" },
        },
      },
    );
    expect(reading.unconfirmed.map((u) => u.kind)).toEqual(["other-value"]);
  });

  it("reads items and a parent in single quotes", async () => {
    const { reading } = await read(
      files([
        "  <style name=\"Title\" parent='Base'>",
        "    <item name='android:textSize'>22sp</item>",
        "    <item name='android:textStyle'>bold</item>",
        "  </style>",
      ]),
      {
        textStyles: {
          "@style/Title": { size: 22, weight: "regular", at: "app/src/main/res/values/styles.xml:2" },
        },
      },
    );
    expect(reading.unconfirmed.map((u) => u.kind)).toEqual(["other-value"]);
    const plain = await read(
      files([
        "  <style name=\"Title\" parent='Base'>",
        "    <item name='android:textSize'>22sp</item>",
        "  </style>",
      ]),
      {
        textStyles: {
          "@style/Title": { size: 22, family: "system", at: "app/src/main/res/values/styles.xml:2" },
        },
      },
    );
    expect(plain.tokens?.typeStyles.find((s) => s.reference === "@style/Title")?.inherits).toContain(
      "family",
    );
  });

  it("reads AppCompat's `fontFamily`, and leaves a family two items give differently unread", async () => {
    const map = {
      textStyles: {
        "@style/Title": { size: 22, family: "system", at: "app/src/main/res/values/styles.xml:2" },
      },
    };
    const style = (items: string[]) =>
      files([
        '  <style name="Title">',
        '    <item name="android:textSize">22sp</item>',
        ...items,
        "  </style>",
      ]);
    const appCompat = await read(style(['    <item name="fontFamily">serif</item>']), map);
    expect(appCompat.reading.unconfirmed.map((u) => u.kind)).toEqual(["other-value"]);
    const both = await read(
      style([
        '    <item name="android:fontFamily">serif</item>',
        '    <item name="fontFamily">monospace</item>',
      ]),
      map,
    );
    expect(both.tokens?.typeStyles.find((s) => s.reference === "@style/Title")?.inherits).toContain("family");
    const custom = await read(
      style(['    <item name="android:textStyle">bold</item>', '    <item name="textStyle">normal</item>']),
      {
        textStyles: {
          "@style/Title": { size: 22, weight: "regular", at: "app/src/main/res/values/styles.xml:2" },
        },
      },
    );
    expect(custom.reading.unconfirmed.map((u) => u.kind)).toEqual(["other-value"]);
  });

  it("leaves a style's parts unread for an item it can't read", async () => {
    const map = {
      textStyles: {
        "@style/Title": { size: 22, family: "system", at: "app/src/main/res/values/styles.xml:2" },
      },
    };
    const { tokens } = await read(
      files([
        '  <style name="Title">',
        '    <item name="android:textSize">22sp</item>',
        '    <item name="android:fontFamily"><![CDATA[serif]]></item>',
        "  </style>",
      ]),
      map,
    );
    expect(tokens?.typeStyles.find((s) => s.reference === "@style/Title")?.inherits).toContain("family");
    for (const items of [
      [
        '    <item name="android:textStyle">normal</item>',
        '    <item name="android:textFontWeight"><![CDATA[700]]></item>',
      ],
      [
        '    <item name="android:textFontWeight"><![CDATA[700]]></item>',
        '    <item name="android:textStyle">normal</item>',
      ],
    ]) {
      const weighted = await read(
        files([
          '  <style name="Title">',
          '    <item name="android:textSize">22sp</item>',
          ...items,
          "  </style>",
        ]),
        {
          textStyles: {
            "@style/Title": { size: 22, weight: "regular", at: "app/src/main/res/values/styles.xml:2" },
          },
        },
      );
      expect(weighted.reading.unconfirmed.map((u) => u.kind)).toEqual(["no-weight"]);
    }
  });

  speedIt("reads a style item padded with long runs of spaces quickly", async () => {
    const map = {
      textStyles: {
        "@style/Title": { size: 22, family: "system", at: "app/src/main/res/values/styles.xml:2" },
      },
    };
    const started = performance.now();
    await read(
      files([
        '  <style name="Title">',
        `    <item name="android:textSize">${" ".repeat(4000)}22sp${" ".repeat(4000)}</item>`,
        "  </style>",
      ]),
      map,
    );
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("reads a self-closing style's parent, though another style follows it on the line", async () => {
    const { tokens } = await read(
      files([
        '  <style name="Base"><item name="android:textSize">22sp</item><item name="android:fontFamily">serif</item></style>',
        '  <style name="Base.Child"/><style name="Other"><item name="android:textSize">14sp</item></style>',
      ]),
      {
        textStyles: {
          "@style/Base.Child": {
            family: "system",
            weight: "regular",
            at: "app/src/main/res/values/styles.xml:3",
          },
        },
      },
    );
    // Not the platform's font, which the parent's serif isn't.
    expect(tokens?.typeStyles.find((s) => s.reference === "@style/Base.Child")?.family).not.toBe("System");
  });

  it("reads no style written inside CDATA text", async () => {
    const { reading } = await read(
      files([
        '  <string name="example"><![CDATA[',
        '    <style name="Title"><item name="android:textSize">99sp</item></style>',
        "  ]]></string>",
        '  <style name="Title">',
        '    <item name="android:textSize">22sp</item>',
        "  </style>",
      ]),
      { textStyles: { "@style/Title": { size: 99, at: "app/src/main/res/values/styles.xml:3" } } },
    );
    expect(reading.unconfirmed.length).toBe(1);
  });

  it("leaves a weight a variable font's axes may give unread", async () => {
    for (const axes of ["'wght' 700", "@string/title_axes"]) {
      const { reading } = await read(
        files([
          '  <style name="Title">',
          '    <item name="android:textSize">22sp</item>',
          `    <item name="android:fontVariationSettings">${axes}</item>`,
          "  </style>",
        ]),
        {
          textStyles: {
            "@style/Title": { size: 22, weight: "regular", at: "app/src/main/res/values/styles.xml:2" },
          },
        },
      );
      expect(reading.unconfirmed.map((u) => u.kind)).toEqual(["no-weight"]);
    }
  });

  it("reads a typeface as the style's family", async () => {
    const { reading } = await read(
      files([
        '  <style name="Title">',
        '    <item name="android:typeface">serif</item>',
        '    <item name="android:textSize">22sp</item>',
        "  </style>",
      ]),
      {
        textStyles: {
          "@style/Title": { size: 22, family: "system", at: "app/src/main/res/values/styles.xml:2" },
        },
      },
    );
    expect(reading.unconfirmed.map((u) => u.kind)).toEqual(["other-value"]);
  });

  it("leaves to a text appearance what the style doesn't set", async () => {
    const { tokens } = await read(
      files([
        '  <style name="Title">',
        '    <item name="android:textAppearance">@style/Serif</item>',
        '    <item name="android:textSize">22sp</item>',
        "  </style>",
      ]),
      {
        textStyles: {
          "@style/Title": {
            size: 22,
            family: "system",
            weight: "regular",
            at: "app/src/main/res/values/styles.xml:2",
          },
        },
      },
    );
    expect(tokens?.typeStyles.find((s) => s.reference === "@style/Title")?.inherits).toEqual([
      "family",
      "weight",
    ]);
  });

  it("reads `textFontWeight` as the style's weight", async () => {
    const { reading } = await read(
      files([
        '  <style name="Title">',
        '    <item name="android:textSize">22sp</item>',
        '    <item name="android:textFontWeight">700</item>',
        "  </style>",
      ]),
      {
        textStyles: {
          "@style/Title": { size: 22, weight: "regular", at: "app/src/main/res/values/styles.xml:2" },
        },
      },
    );
    expect(reading.unconfirmed.map((u) => u.kind)).toEqual(["other-value"]);
  });

  it("reads a size through `@dimen/` only from a dimension, and a dimension mapped as a style", async () => {
    const { reading, tokens } = await read(
      files([
        '  <integer name="text_large">99</integer>',
        '  <style name="Title">',
        '    <item name="android:textSize">@dimen/text_large</item>',
        "  </style>",
      ]),
      {
        textStyles: {
          "@style/Title": { size: 22, at: "app/src/main/res/values/styles.xml:3" },
          "@dimen/text_large": { size: 22, at: "app/src/main/res/values/dimens.xml:2" },
        },
      },
    );
    expect(reading.unconfirmed).toEqual([]);
    expect(tokens?.typeStyles.filter((s) => s.kind === "app").map((s) => s.size)).toEqual([22, 22]);
  });
});

describe("agent map: text styles written in more ways", () => {
  it("reads a name the map gives in another case, and no other name", async () => {
    const lines = ["export const type = {", "  h1: { fontSize: 50 },", "  h2: { fontSize: 38 },", "};"];
    const { reading } = await read(APPS.js.files(lines), {
      textStyles: {
        H1: { size: 50, at: "src/theme.ts:3" },
        H3: { size: 38, at: "src/theme.ts:4" },
      },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["H3"]);
  });

  it("reads a Swift case's value returned on the line below, and not one that does more", async () => {
    const lines = [
      "enum Type {",
      "  case heading, body",
      "  var font: UIFont {",
      "    switch self {",
      "    case .heading:",
      "      return UIFont.systemFont(ofSize: 28)",
      "    case .body:",
      "      return UIFont.systemFont(ofSize: 17)",
      "      print(1)",
      "    }",
      "  }",
      "}",
    ];
    const { reading } = await read(APPS.swift.files(lines), {
      textStyles: {
        "Type.heading": { size: 28, family: "system", at: "App/Theme.swift:6" },
        "Type.body": { size: 17, family: "system", at: "App/Theme.swift:8" },
      },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["Type.body"]);
  });

  it("reads an Android style the map gives at one of its items' lines", async () => {
    const files = {
      "app/src/main/java/a/Main.kt":
        'import androidx.compose.runtime.Composable\n@Composable fun S() { Text("a") }',
      "app/src/main/res/values/styles.xml": [
        "<resources>",
        '  <style name="TextBottomNav">',
        '    <item name="android:textSize">11sp</item>',
        "  </style>",
        '  <style name="Empty"/>',
        '  <dimen name="gap">4dp</dimen>',
        "</resources>",
      ].join("\n"),
    };
    const { reading } = await read(files, {
      textStyles: {
        "R.style.TextBottomNav": { size: 11, at: "app/src/main/res/values/styles.xml:3" },
        // Outside any style: no style's.
        "R.style.Empty": { size: 4, at: "app/src/main/res/values/styles.xml:6" },
      },
    });
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["R.style.Empty"]);
  });

  it("reads a JavaScript family written as a name, through the name", async () => {
    const files = {
      ...APPS.js.files([
        "import fonts from './fonts';",
        "export const button = {",
        "  fontFamily: fonts.bold,",
        "};",
        "export const caption = {",
        "  fontFamily: fonts.regular,",
        "};",
      ]),
      "src/fonts.ts": "export default {\n  bold: 'Lato',\n  regular: 'Lato',\n};",
    };
    const { reading, tokens, at } = await read(files, {
      textStyles: {
        button: { family: "Lato", at: "src/theme.ts:3" },
        caption: { family: "Inter", at: "src/theme.ts:6" },
      },
    });
    expect(reading.unconfirmed.map((u) => [u.reference, u.kind])).toEqual([["caption", "other-value"]]);
    const button = tokens?.typeStyles.find((s) => s.reference === "button");
    expect(at(button?.locations?.fontFamily)).toBe("Lato");
  });

  it("takes a family only from an owner declared as a literal, not one a scope, a call or a condition gives", async () => {
    const files = {
      ...APPS.js.files([
        "import { fonts } from './fonts';",
        "for (const fonts of [{ regular: 'Inter' }]) {",
        "  const a = { fontFamily: fonts.regular };",
        "}",
        "try {} catch (fonts) {",
        "  const b = { fontFamily: fonts.regular };",
        "}",
        "const opaque = getFonts();",
        "export const c = { fontFamily: opaque.regular };",
        "const maybe = false ? { regular: 'Lato' } : {};",
        "export const d = { fontFamily: maybe.regular };",
        "const spread = { ...base, regular: 'Lato' };",
        "export const e = { fontFamily: spread.regular };",
        "export const f = { fontFamily: fonts.regular };",
        "const changed = { regular: 'Lato' };",
        "changed.regular = 'Inter';",
        "export const g = { fontFamily: changed.regular };",
        "import { renamed } from './renamed';",
        "export const h = { fontFamily: renamed.regular };",
        "const proto = { __proto__: 'Lato' };",
        "export const i = { fontFamily: proto.__proto__ };",
      ]),
      "src/fonts.ts": "export const fonts = { regular: 'Lato' };",
      "src/other.ts": "export const opaque = { regular: 'Lato' };",
      "src/renamed.ts":
        "const renamed = { regular: 'Lato' };\nconst actual = { regular: 'Inter' };\nexport { actual as renamed };",
    };
    const { reading } = await read(files, {
      textStyles: Object.fromEntries(
        [
          ["a", 4],
          ["b", 7],
          ["c", 10],
          ["d", 12],
          ["e", 14],
          ["f", 15],
          ["g", 18],
          ["h", 20],
          ["i", 22],
        ].map(([reference, line]) => [reference, { family: "Lato", at: `src/theme.ts:${line}` }]),
      ),
    });
    // `f` too: the file binds `fonts` again (the loop's, the catch's), so none of its `fonts` is surely the import.
    expect(reading.unconfirmed.map((u) => u.reference).sort()).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
      "f",
      "g",
      "h",
      "i",
    ]);
  });

  it("takes a family through an import by its own name or an alias, and not through a write or an escape", async () => {
    const files = {
      ...APPS.js.files([
        "import { fonts } from './fonts';",
        "import { actual as aliased } from './aliased';",
        "export const a = { fontFamily: fonts.regular };",
        "export const b = { fontFamily: aliased.regular };",
        "const local = { regular: 'Lato' };",
        "(local).regular = 'Inter';",
        "export const c = { fontFamily: local.regular };",
        "const escaped = { '\\u0061': 'Lato', a: 'Inter' };",
        "export const d = { fontFamily: escaped['\\u0061'] };",
      ]),
      "src/fonts.ts": "export const fonts = { regular: 'Lato' };",
      "src/aliased.ts": "export const actual = { regular: 'Lato' };",
    };
    const { reading } = await read(files, {
      textStyles: {
        a: { family: "Lato", at: "src/theme.ts:4" },
        b: { family: "Lato", at: "src/theme.ts:5" },
        c: { family: "Lato", at: "src/theme.ts:8" },
        d: { family: "Lato", at: "src/theme.ts:10" },
      },
    });
    expect(reading.unconfirmed.map((u) => u.reference).sort()).toEqual(["c", "d"]);
  });

  it("doesn't take a family from an owner a nested object of escapes from, or a loop writes", async () => {
    const files = {
      ...APPS.js.files([
        "const fonts = { group: { regular: 'Lato' } };",
        "const group = fonts.group;",
        "export const a = { fontFamily: fonts.group.regular };",
        "const looped = { group: { regular: 'Lato' } };",
        "for ([looped.group.regular] of [['Inter']]) {}",
        "export const b = { fontFamily: looped.group.regular };",
        "const kept = { group: { regular: 'Lato' } };",
        "export const c = { fontFamily: kept.group.regular };",
      ]),
    };
    const { reading } = await read(files, {
      textStyles: {
        a: { family: "Lato", at: "src/theme.ts:4" },
        b: { family: "Lato", at: "src/theme.ts:7" },
        c: { family: "Lato", at: "src/theme.ts:9" },
      },
    });
    expect(reading.unconfirmed.map((u) => u.reference).sort()).toEqual(["a", "b"]);
  });

  it("doesn't take a family through an export imported twice, nor mix up keys, nor fail on a long chain", async () => {
    const files = {
      ...APPS.js.files([
        "import { fonts as a, fonts as b } from './fonts';",
        "b.regular = 'Inter';",
        "export const first = { fontFamily: a.regular };",
        "const keys = { 'a\\u0000b': 'Lato', a: { b: 'Inter' } };",
        "export const second = { fontFamily: keys['a\\u0000b'] };",
        "export const third = { fontFamily: keys.a.b };",
      ]),
      "src/fonts.ts": "export const fonts = { regular: 'Lato' };",
    };
    const { reading } = await read(files, {
      textStyles: {
        first: { family: "Lato", at: "src/theme.ts:4" },
        second: { family: "Lato", at: "src/theme.ts:6" },
        third: { family: "Lato", at: "src/theme.ts:7" },
      },
    });
    expect(reading.unconfirmed.map((u) => [u.reference, u.kind]).sort()).toEqual([
      ["first", "no-family"],
      ["third", "other-value"],
    ]);
    // Another name for the same file's owner, however the module's spelled or the owner's exported.
    for (const [imports, change, use, exported] of [
      ["import { fonts as a } from './fonts';\nimport { fonts as b } from './fonts.ts';", "b", "a", ""],
      [
        "import { fonts } from './fonts';\nimport { other } from './fonts';",
        "other",
        "fonts",
        "\nexport { fonts as other };",
      ],
      [
        "import { fonts } from './fonts';\nconst { fonts: other } = await import('./fonts');",
        "other",
        "fonts",
        "",
      ],
      ["import { fonts } from './fonts';\nconst other = (await import(where)).fonts;", "other", "fonts", ""],
      ["import { fonts } from './fonts';\nimport other = require('./fonts');", "other", "fonts", ""],
      ["import { fonts } from './fonts';\nconst other = (require)('./fonts').fonts;", "other", "fonts", ""],
      ["import { fonts } from './fonts';\nconst load = require;", "unrelated", "fonts", ""],
      ["import { fonts as a } from './fonts';\nimport { fonts as b } from './shared';", "b", "a", ""],
      ["import { fonts } from './fonts';\nimport * as other from './fonts.js';", "other.fonts", "fonts", ""],
      // The declaring file changes it under its own other name.
      [
        "import { fonts } from './fonts';\n",
        "unrelated",
        "fonts",
        "\nimport * as self from './fonts';\nself.fonts.regular = 'Inter';",
      ],
    ]) {
      const twice = await read(
        {
          ...APPS.js.files([
            `${imports}`,
            `${change}.regular = 'Inter';`,
            `export const s = { fontFamily: ${use}.regular };`,
          ]),
          "src/fonts.ts": `export const fonts = { regular: 'Lato' };${exported}`,
          // `./shared` names two files: either may be the owner's.
          "src/shared.ts": "export * from './fonts';",
          "src/shared/index.ts": "export * from '../fonts';",
        },
        { textStyles: { s: { family: "Lato", at: "src/theme.ts:5" } } },
      );
      expect(twice.reading.unconfirmed.map((u) => u.reference)).toEqual(["s"]);
    }
    // A chain thousands of members long is read in a loop, not one call per member.
    const { memberAt } = await import("../../src/scan/map/read-js-source.js");
    const chain = `other${".a".repeat(16000)}`;
    const code = `const noise = ${chain};`;
    const start = code.indexOf("other");
    expect(memberAt("src/theme.ts", code, { start, end: start + chain.length })?.length).toBe(16001);
  });

  it("reads an `.mjs` import from its `.mts` source, not a `.ts` of the name", async () => {
    const { reading } = await read(
      {
        ...APPS.js.files([
          "import { fonts } from './fonts.mjs';",
          "export const a = { fontFamily: fonts.regular };",
        ]),
        "src/fonts.ts": "export const fonts = { regular: 'Lato' };",
        "src/fonts.mjs.ts": "export const fonts = { regular: 'Lato' };",
        "src/fonts.mts": "export const fonts = { regular: 'Inter' };",
      },
      { textStyles: { a: { family: "Lato", at: "src/theme.ts:3" } } },
    );
    expect(reading.unconfirmed.map((u) => u.kind)).toEqual(["other-value"]);
  });

  it("doesn't take a family from a declaring file that imports the using one back", async () => {
    for (const at of ["src/theme.ts:4", "./src/theme.ts:4", "src/../src/theme.ts:4"]) {
      const { reading } = await read(
        {
          ...APPS.js.files([
            "import { fonts } from './fonts';",
            "export { fonts as alias };",
            "export const s = { fontFamily: fonts.regular };",
          ]),
          "src/fonts.ts":
            "import { alias } from './theme';\nexport const fonts = { regular: 'Lato' };\nalias.regular = 'Inter';",
        },
        { textStyles: { s: { family: "Lato", at } } },
      );
      expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["s"]);
    }
  });

  it("sees a change through what only types it", async () => {
    for (const change of ["(fonts.regular satisfies any)++;", "(<any>fonts.regular)++;"]) {
      const { reading } = await read(
        APPS.js.files([
          "const fonts: { regular: any } = { regular: 'Lato' };",
          change,
          "export const s = { fontFamily: fonts.regular };",
        ]),
        { textStyles: { s: { family: "Lato", at: "src/theme.ts:4" } } },
      );
      expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["s"]);
    }
  });

  it("reads code that comment blanking would hide, and a class's heritage, as code", async () => {
    for (const between of [
      "const r = /[//]/; fonts.regular = 'Inter';",
      "const r = /[/*]/; fonts.regular = 'Inter'; /* */ /]/;",
      "class C extends (fonts.regular = 'Inter', Object) {}",
    ]) {
      const { reading } = await read(
        APPS.js.files([
          "const fonts = { regular: 'Lato' };",
          between,
          "export const s = { fontFamily: fonts.regular };",
        ]),
        { textStyles: { s: { family: "Lato", at: "src/theme.ts:4" } } },
      );
      expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["s"]);
    }
  });

  speedIt("finds many families in one long expression quickly", async () => {
    const count = 4000;
    // One expression over many lines, each term on its own, built as a deep tree of `+`.
    const terms = Array.from({ length: count }, (_, i) => `  { s${i}: { fontFamily: fonts.regular } } +`);
    const files = APPS.js.files([
      "const fonts = { regular: 'Lato' };",
      "export const values =",
      ...terms,
      "  {};",
    ]);
    const textStyles = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`s${i}`, { family: "Lato", at: `src/theme.ts:${i + 4}` }]),
    );
    const started = performance.now();
    await read(files, { textStyles });
    expect(performance.now() - started).toBeLessThan(6000);
  });

  it("doesn't take a family from an owner holding a function, which may change it", async () => {
    const { reading } = await read(
      APPS.js.files([
        "const fonts = { regular: 'Lato', change() { this.regular = 'Inter'; } };",
        "fonts.change`x`;",
        "export const a = { fontFamily: fonts.regular };",
      ]),
      { textStyles: { a: { family: "Lato", at: "src/theme.ts:4" } } },
    );
    expect(reading.unconfirmed.map((u) => u.reference)).toEqual(["a"]);
  });

  speedIt("finds the style a line is in quickly, past thousands of styles", async () => {
    const count = 8000;
    const files = {
      "app/src/main/java/a/Main.kt":
        'import androidx.compose.runtime.Composable\n@Composable fun S() { Text("a") }',
      "app/src/main/res/values/styles.xml": [
        "<resources>",
        ...Array.from({ length: count }, (_, i) => `  <style name="S${i}"/>\n`),
        "</resources>",
      ].join("\n"),
    };
    const textStyles = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `R.style.S${i}`,
        { size: 11, at: `app/src/main/res/values/styles.xml:${2 * i + 3}` },
      ]),
    );
    const started = performance.now();
    await read(files, { textStyles });
    expect(performance.now() - started).toBeLessThan(4000);
  });

  speedIt("reads a file of unterminated style tags quickly", async () => {
    const files = {
      "app/src/main/java/a/Main.kt":
        'import androidx.compose.runtime.Composable\n@Composable fun S() { Text("a") }',
      "app/src/main/res/values/styles.xml": `<resources>\n${"<style ".repeat(32000)}\n</resources>`,
    };
    const started = performance.now();
    await read(files, {
      textStyles: { "R.style.S": { size: 11, at: "app/src/main/res/values/styles.xml:1" } },
    });
    expect(performance.now() - started).toBeLessThan(4000);
  });

  speedIt("reads a long expression of an owner's members quickly", async () => {
    const terms = Array(8000).fill("fonts.regular").join(" + ");
    const files = APPS.js.files([
      "const fonts = { regular: 'Lato' };",
      `export const all = ${terms};`,
      "export const a = { fontFamily: fonts.regular };",
    ]);
    const started = performance.now();
    const { reading } = await read(files, { textStyles: { a: { family: "Lato", at: "src/theme.ts:4" } } });
    expect(performance.now() - started).toBeLessThan(4000);
    expect(reading.unconfirmed).toEqual([]);
  });

  it("doesn't take a family through a name it can't read, a bare one, or a font's file name", async () => {
    const files = {
      ...APPS.js.files([
        "const fonts = { bold: getFamily() };",
        "export const a = { fontFamily: fonts.bold };",
        "import family from './font';",
        "export const b = { fontFamily: family };",
        "export const c = { fontFamily: weights.bold };",
        "export const d = { fontFamily: fonts.group['['] };",
        "export const e = { fontFamily: fonts.regular + ' 2' };",
        "import { actual as aliased } from './aliased';",
        "export const f = { fontFamily: aliased.regular };",
        "export function make(fonts) {",
        "  return { fontFamily: fonts.regular };",
        "}",
        "export const g = { fontFamily: typed.regular };",
      ]),
      "src/typed.ts": "type typed = { regular: 'Lato' };\nexport const typed = makeFonts();",
      "src/aliased.ts":
        "export const actual = { regular: 'Inter' };\nexport const aliased = { regular: 'Lato' };",
      "src/other.ts": "export const fonts = { bold: 'Lato' };\nexport const family = 'Lato';",
      "src/font.ts": "export default 'Inter';",
      "src/weights.ts": "export const weights = { bold: 'Lato-Bold' };",
    };
    const { reading } = await read(files, {
      textStyles: {
        a: { family: "Lato", at: "src/theme.ts:3" },
        b: { family: "Lato", at: "src/theme.ts:5" },
        c: { family: "Lato", weight: "regular", at: "src/theme.ts:6" },
        d: { family: "Lato", at: "src/theme.ts:7" },
        e: { family: "Lato", at: "src/theme.ts:8" },
        f: { family: "Lato", at: "src/theme.ts:10" },
        "make.fonts": { family: "Lato", at: "src/theme.ts:12" },
        g: { family: "Lato", at: "src/theme.ts:14" },
      },
    });
    expect(reading.unconfirmed.map((u) => u.reference).sort()).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
      "f",
      "g",
      "make.fonts",
    ]);
  });
});
