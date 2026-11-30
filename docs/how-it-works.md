# How Designlane works

This page explains how Designlane turns an app's code into its design system, one step at a time, with where each
step lives in `src/`.

## The big picture

```
 app folder
     │
     ▼
 1. List the files ─────────────── src/scan/files.ts
     │
     ▼
 2. Each framework reads them ──── src/frameworks/   (SwiftUI, Compose, React Native)
     │   views, screens, tokens
     ▼
 3. (optional) Check an agent's map ── src/scan/agent-map.ts
     │   keep only the entries the code bears out
     ▼
 4. Write the outputs ──────────── src/output/, src/drift/, src/catalog/
     │   tokens.json, DESIGN.md, catalog.html, drift.md
     ▼
 5. Use them ───────────────────── figma-plugin/ (sync), src/edit/ (code edits), src/read/ and src/mcp/ (agents)
```

Two rules hold everywhere:

- **Deterministic.** Designlane reads code by its structure, with rules rather than AI, so the same code always
  gives the same result, offline.
- **Accurate over complete.** Designlane would rather miss a token than report a wrong one, so the readers leave
  out what they can't be sure of. The map check says why it refused each entry, and the doctor says which screens
  it couldn't read.

## 1. Listing the files

Every scan starts in `src/scan/index.ts`: `designlane` itself calls `scanRepo(dir)`, and the doctor and the library
call the two steps it's made of. `createContext` lists the app's files, skipping hidden folders, dependencies, build
output and symlinks, up to 20,000 files (`src/scan/files.ts`); a file too large to be source is left unread. Then
`scanContext` hands the files to each framework.

## 2. Each framework reads the code

A framework is a plugin (`src/frameworks/plugin.ts`) with one job: given the files, return what it found, or nothing
when the app doesn't use that framework. What it returns:

- **Views**: each SwiftUI view, composable or React component, with facts about it. A shared classifier
  (`src/scan/classify.ts`) decides from those facts which views are screens.
- **Tokens**: colors (with dark values and themes), text styles, fonts, spacing and corner radii, with the file and
  line each is written on where there is one. A spacing value written in place, for example, is just a number.
- **Links**: which screen opens which, when the app's navigation can be read.

| Framework | Start reading at | Its files |
| --- | --- | --- |
| SwiftUI | `swiftui.ts` | `swift*`, `swiftui-*`, `xcode-colors.ts` (asset catalogs) |
| Jetpack Compose | `compose.ts` | `compose-*`, `kotlin-*`, `android-*` (XML resources), `material-type.ts` |
| React Native | `react-native.ts` | `rn-*`, `js-*`, `tailwind-*` |

Each reader handles one kind of thing: `compose-colors.ts` reads Compose colors, `swift-font-*.ts` read Swift
fonts, `rn-scales.ts` reads React Native spacing and radii. To see why a value was or wasn't read, start at the
framework's `tokens` function and follow the kind.

## 3. Checking a coding agent's map

Designlane's readers know the common ways apps write tokens, but they can't always tell which values are the design
system. A coding agent can. `designlane prompt` prints instructions for one to write a map, `designlane/agent.json`: each
token with its value and the file and line it's written on, and the app's main components. Then
`designlane --from-agent designlane/agent.json` checks the map.

Agents make mistakes, so Designlane doesn't trust the map. For each entry, it opens the file at that line and checks
two things:

1. **The name is defined there.** `Palette.blue` at `Theme.swift:14` must be declared on that line, or by a
   definition that starts up to eight lines above it and holds it (a style object whose `fontSize: 20,` the map
   points at).
2. **The value is written there whole.** The code must give `#3366CC` itself, or a name Designlane already
   confirmed as `#3366CC`. A value the code works out as the app runs (scaled by screen size, chosen by a condition)
   isn't confirmed, because nothing in the code says what it is.

A text style is checked part by part: it can be kept with its size confirmed and its family left out, when the
family comes from somewhere the check can't follow.

What passes becomes the app's tokens: for each kind the map gives (colors, text styles, spacing, radii), the map's
confirmed entries replace Designlane's own named ones, and a kind the map leaves empty keeps Designlane's reading; what doesn't is listed in `designlane/agent-check.json` with a reason, for the
agent to fix its map. A wrong confirmation is worse than a wrong refusal: a refusal costs one token, but a wrong value
reaches Figma. What counts as a token at all, and how we measure how well Designlane finds them, is in
[how-we-check.md](how-we-check.md).

Step by step, for one entry (`src/scan/agent-map.ts` ties these together):

```
 map entry: "spacing.md": { "value": 16, "at": "theme.ts:4" }
     │
     ▼
 check the shape ─────────────── map/schema.ts          a place without a line: invalid-entry
     │
     ▼
 find the definition ─────────── map/check-places.ts    nothing named md on line 4: no-definition
     │                           map/read-definitions.ts
     ▼
 read the value written there ── map/read-numbers.ts    md: 4 * BASE is worked out: no-number
     │                           (read-colors.ts, read-text-styles.ts for the other kinds)
     ▼
 compare with the map's ──────── map/check-numbers.ts   md: 12 when the map says 16: other-value
     │                           (check-colors.ts, check-text-styles.ts)
     ▼
 confirmed
```

Each refusal has a kind that stays the same from release to release (`no-definition`, `other-value` and so on, listed
in `map/schema.ts`), so an agent, or a person, knows what to fix.

| File | What it does |
| --- | --- |
| `map/schema.ts` | The map's shape, and the kinds of reasons an entry is refused. |
| `map/check-places.ts` | Finds the definition at the place the map gives, by the name the code writes. |
| `map/check-colors.ts` | Checks colors, following one written as another's name (`primary = Purple40`). |
| `map/check-text-styles.ts` | Checks text styles part by part: size, family and weight. |
| `map/check-numbers.ts` | Checks spacing and corner radii. |
| `map/check-across-files.ts` | Follows a name to where it's defined, in the file or the one it's imported from. |
| `map/check-unlisted.ts` | Lists tokens Designlane read that the map leaves out, for the agent to look at and add if they're tokens. |
| `map/read-definitions.ts` | What a line defines, and the value it's given. |
| `map/read-colors.ts`, `read-numbers.ts`, `read-text-styles.ts` | The value a definition gives, of each kind, written whole. |
| `map/read-js-source.ts`, `read-js-owners.ts` | JavaScript and TypeScript read with TypeScript's own parser, for names like `fonts.bold`. |
| `map/code-text.ts` | Text helpers every check shares: comments and strings blanked, lines, brackets. |

Each file starts with what it does, with one example it confirms and one it refuses.

The map cases in `tests/fixtures/maps/` show every rule at work: a few lines of code, a map of them, and which
entries Designlane confirms. They're the quickest way to learn what the check accepts.

## 4. Writing the outputs

| File | What it is | Written by |
| --- | --- | --- |
| `tokens.json` | The design system, for Figma and other tools | `src/output/tokens-json.ts` |
| `DESIGN.md` | The design system for people and coding agents to read, with every value the code uses and the app's screens | `src/output/design-md.ts` |
| `catalog.html` | Every component, with its parameters and where it's used | `src/catalog/`, `src/output/catalog-html.ts` |
| `drift.md` | Where screens skip the design system: colors written as values, spacing and radii off the scale, text styles written in place, near-duplicate components | `src/drift/` |

A repo with an iPhone and an Android app gets a tokens file for each (`tokens.ios.json`, `tokens.android.json`).

## 5. Using them

- **Figma** (`figma-plugin/`): the plugin reads `tokens.json` from the app's GitHub repo and updates the file's
  variables and text styles. A change made in Figma can go back to the code as a pull request.
- **Code edits** (`src/edit/`): `designlane edit` changes a color or a text style's size, family or weight in the
  one place the code writes it. When
  that place isn't clear (two files declare it, or it's worked out), it refuses and says why, rather than guess.
- **Library** (`src/read/`): `designlane/read` reads a screen's layout, parts, strings and tokens, for tools built
  on Designlane.
- **Agents** (`src/mcp/`): `designlane mcp` gives a coding agent tools while it builds: the design system, components
  and views, screen links, drift, and saving a preview.
- **Doctor** (`src/cli/doctor.ts`): `designlane doctor` lists the screens whose layout Designlane couldn't read, and
  what it may have read wrong, with where, so a problem can be reported as an issue.

## Where to start

- **To fix something Designlane reads wrong**, add a case (see CONTRIBUTING.md), then follow the step above it fails
  at.
- **To understand one reader**, read its tests: `tests/unit/` has a file per area, and each test is a few lines of
  app code and what Designlane should find.
- **To see what changed between releases**, read CHANGELOG.md.

## Words used in the code

| Word | Meaning |
| --- | --- |
| token | A named design value the app offers everywhere: a color, text style, spacing step or corner radius. |
| reference | How the code refers to a token: `Theme.primary`, `R.color.blue_500`. |
| location | The file, line and span (the exact characters) a value is written at, so it can be edited there. |
| scale | The app's named spacing or radius steps. |
| drift | Where code skips the design system: a value written in place where a token could be used, spacing or a radius off the scale, a near-duplicate component. |
| map | A coding agent's list of the app's tokens and main components, with where each is written. |
| confirmed / refused | Whether the map check found the code bears an entry out. |
| unlisted | A token Designlane's own readers found that the agent's map leaves out. |
