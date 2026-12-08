<div align="center">

<img src="assets/mycelium.svg" alt="mycelium" width="330" />

# mycelium

Live, named handles on the components of a codebase, so an agent can ask for "the settings dialog" and get back exactly its code, from every file it spans, without searching for it. The names keep pointing at the right code as it's edited, split, renamed and moved.

</div>

## Why

An agent asked to change "the settings dialog" usually starts by searching for it, and in a real app the answer is spread across several files: the component, its stylesheet, a hook, a defaults file, the toggle it renders. mycelium gives each component a name and works out its extent from the code itself. The agent keeps a one-line-per-component catalog in context, and when it needs one, `myc show <slug>` returns all of it in one call.

Only a component's root declaration is stored. The files it owns, the ones it shares, and the components it renders are traced from the import graph on every lookup, so they can't go stale.

## Install

Needs [bun](https://bun.sh).

```sh
make
```

This builds a single `myc` binary and installs it to `~/.local/bin`. `make update` rebuilds and reinstalls it, and `make test` runs the typecheck and the test suite.

## Quick start

From anywhere inside a project (or with `-C <dir>`):

```console
$ myc scan
src/app/page.tsx#Home                           screen              → home-page
src/components/Card.tsx#Card                    component           → card
src/components/ToggleSwitch.tsx#ToggleSwitch    component           → toggle-switch
src/settings/SettingsDialog.tsx#SettingsDialog  component           → settings-dialog
src/settings/SettingsDialog.tsx#SettingsBadge   component           → settings-badge

5 unregistered. Register one with: myc add <slug> <file#Symbol> --note "<what it is>"

$ myc add src/components/ToggleSwitch.tsx --note "on/off switch with a label"
$ myc add src/settings/SettingsDialog.tsx#SettingsDialog --note "preferences modal with tabs and toggles"

$ myc list
settings-dialog — preferences modal with tabs and toggles
toggle-switch — on/off switch with a label
```

`myc list` is the catalog to put in an agent's context: about 15 tokens per component. `show` returns the component itself:

```console
$ myc show settings-dialog
settings-dialog — Settings dialog  [ok]
preferences modal with tabs and toggles

root     src/settings/SettingsDialog.tsx#SettingsDialog:16
files    src/settings/SettingsDialog.tsx:1,3-24
         src/settings/SettingsDialog.module.css
         src/settings/defaults.ts
         src/settings/useSettings.ts
uses     toggle-switch
shared   src/lib/cn.ts
used by  src/app/page.tsx (home-page)

── src/settings/SettingsDialog.tsx:1,3-24
import styles from "./SettingsDialog.module.css";
// …
import { useSettings } from "./useSettings";
...
```

`SettingsDialog.tsx` also declares `SettingsBadge`, so only lines 1 and 3–24 belong to the dialog. Line 2 is the badge's own stylesheet import, and `// …` marks the gap. `ToggleSwitch` is registered separately, so the dialog lists it under `uses` and stops tracing there. `cn.ts` is imported from elsewhere in the app too, so it's linked under `shared` rather than included.

After edits, `check` finds every component again:

```console
$ myc check
changed   home-page        changed src/app/page.tsx
relinked  settings-dialog  src/settings/SettingsDialog.tsx#SettingsDialog → src/settings/SettingsDialog.tsx#PreferencesDialog (renamed)
ok        toggle-switch

2 changed since last recorded; myc check --update records them
```

## Commands

| Command | What it does |
|---|---|
| `myc list` | The catalog: `slug — note`, one line per registered component. |
| `myc search <words>` | Registered components by name, alias, note, tag or path, with typo suggestions. |
| `myc show <slug>... [--no-code]` | A component's code from every file it spans, root first, plus what it uses and what uses it. |
| `myc scan [--all]` | Components in the code that aren't registered yet, with suggested slugs. `--all` includes unexported ones. |
| `myc add [<slug>] <file[#Symbol]>` | Register a component by its root declaration. With no `#Symbol`, the file's only (or default) component is used. Takes `--name`, `--note`, `--level atom|molecule|organism|template|page`, `--tags a,b`, `--alias <name>`, `--pin <file>` and `--example '<name>={json props}'` (repeat `--alias`, `--pin` and `--example` for more than one). |
| `myc add --all [--tags a,b]` | Register everything `scan` lists, under its suggested slugs: a whole project's library in one call. Screens go on the sheet as pages and layouts as templates; notes can be added later with `edit`. |
| `myc edit <slug>` | Change an entry: `--name --note --tags --alias --unalias --root --pin --unpin --example --unexample --level`. |
| `myc sheet` | The design sheet as text (or `--json`): components by level, their verdicts, what changed since it was approved, the project's tokens, and what isn't on the sheet yet. |
| `myc restore <slug> [--to <id>]` | Keep old: put a component's own files back as they were approved. Files it shares with other code are left and listed. |
| `myc check [--update]` | Re-find every component after edits. `--update` records the new state. Exits 1 if any component is orphaned. |
| `myc remove <slug>` | Unregister a component. The code is untouched. |
| `myc play [--port 4777]` | Serve the design sheet: every component rendered live from the code, by level, with a verdict and notes on each. See [The design sheet](#the-design-sheet). |
| `myc mcp` | Serve the commands above as MCP tools over stdio. |

Every command takes `--json` for machine-readable output and `-C <dir>` to run against another directory. `myc --version` prints the version.

## Using it from a harness

mycelium is the backend for a component library; whatever shows or uses that library is up to the harness. There are three ways in, all the same commands underneath:

- **MCP:** `myc mcp`. The server tells the model how to use the tools, and keeps each project's analysis loaded between calls, dropping it the moment a file changes. The first call on a large project takes a second or several; the ones after it take milliseconds.
- **CLI:** `myc <command> --json`. Results are JSON on stdout. Errors are `{"error": "…"}`, with exit code 2 for bad arguments and 1 for failures; `show` and `check` also exit 1 when a component is orphaned. Each call reads the project afresh.
- **Library:** import from `src/index.ts` (Bun). Keep a `Workspaces` for a long-running process, as the MCP server does.

A typical loop for a harness:

1. On opening a project: `add --all` the first time (or `scan`, and let an agent register the ones worth naming), then `list` into the agent's context. It's about 15 tokens per component.
2. When the agent needs one: `search` by the user's words, then `show` to get its code from every file it spans, with line ranges.
3. After the agent edits code: `check` says which components changed, moved or are gone; `check --update` records the new state.
4. To show components to a person: `play` serves the design sheet at its root. A harness drawing its own reads the sheet from `sheet --json` (or the playground's `/api/sheet`), writes what the user says through `POST /api/design/review`, and keeps a version with `POST /api/design/keep`; see [The design sheet](#the-design-sheet). One component embeds as `<url>c/<slug>?example=<name>` in an iframe, which posts `{ myc: { slug, at, height, empty } }` to its parent so the frame can fit its content.

The registry is plain files in `.mycelium/components/`, one JSON file per component, so a harness can also read it directly or commit it with the project.

## MCP server

`myc mcp` gives agents the same commands as tools: `list`, `search`, `show`, `scan`, `add`, `edit`, `check`, `sheet`, `restore`, `remove` and `play`, which starts the playground inside the server and returns its URLs (it stops when the client disconnects). They return the text the CLI prints (pass `json: true` for JSON), and each takes `dir` to point it at a project other than the one the server started in. Errors come back as tool errors with the CLI's message, typo suggestions included.

```sh
claude mcp add mycelium -- myc mcp
```

Or in any client's config:

```json
{ "mcpServers": { "mycelium": { "command": "myc", "args": ["mcp"] } } }
```

## The design sheet

`myc play` serves the project's design sheet: every registered component by level (tokens, atoms, molecules, organisms, templates, pages, and unsorted for those without a level), each drawn live from its code, with "Looks right", "Change it" and "Discuss" and a line to write a note on. Pictures can be pasted or dropped into a note. Below them, the components in the code that aren't on the sheet yet. Tokens are read from the custom properties the global stylesheets set, every app's in a monorepo.

Verdicts and notes go into the review file [gusteau](https://github.com/justin06lee/gusteau) keeps (`design/review.json`, or wherever `.gusteau/project.yaml` says), in its format, so `gusteau review` hands them to the agent and `gusteau review reply` answers on the sheet.

Approving a component keeps a snapshot of it: every project file its render used, its stylesheets and tokens included, in `.mycelium/snapshots/` (on this machine only; the folder ignores itself). When any of them changes in what it says (comments and formatting don't count), the component shows both versions side by side, the approved one built from the snapshot and the new one from disk, both live. **Keep new** approves what it is now. **Keep old** puts the component's own files back as approved; files it shares with other code are left, since putting them back would undo other components, and the note it leaves in the thread says which. `myc restore` does the same from the shell.

For a harness: `GET /api/sheet` (or `myc sheet --json`) is the sheet as data: `items` with `slug`, `name`, `note`, `level`, `render` (the path to frame), `needs` (required props nothing gives it, when it has no examples), `verdict`, `thread`, `approved`, and `changed: { own, other, before }`, where `before` renders the approved version; `tokens`, grouped; and `inbox`. `POST /api/design/review { id, verdict?, text?, images? }` is what the user says (an approval keeps a snapshot), and `POST /api/design/keep { id, keep: "new" | "old" }` keeps a version.

## Live rendering

`myc play` renders every registered component from its actual code, the way a component library's demo pages do. Nothing is a screenshot. Each page is bundled with Bun when it loads, so it always shows the current code, and it reloads itself when a file changes.

```sh
myc edit card --example 'basic={"title":"Hello"}' --example 'long={"title":"A much longer title"}'
myc play
# myc play: http://localhost:4777/  (12 components; Ctrl-C stops it)
#   http://localhost:4777/c/card
```

- `/` is the design sheet. A frame pulses while its component builds, then its render fades in at its own height; one that draws nothing says so, naming the required props nothing gives it (`needs` in `/api/sheet`) when it has no examples. `/c/<slug>` renders one with all its examples (`?at=<snapshot>` as it was approved); `/c/<slug>?example=<name>` renders just one, for embedding; `/api/components` lists them as JSON. Rendered pages post `{ myc: { slug, at, height, empty } }` to their parent so an embedding iframe can fit its content (`empty` is true when no example drew anything; one drawn fixed over the window, like a dialog, gets 600px). The frames on a page share one live-reload connection, however many there are.
- **Examples** are named prop sets stored with the entry. For props JSON can't express (JSX children, callbacks inside objects), export components from `.mycelium/examples/<slug>.tsx`; each named export is one more example.
- **Callbacks** an example leaves out are filled in from the component's prop types with functions that log their calls (`settings-panel · onPatch {…}`), so clicking around doesn't crash.
- **Styles** go through the project's own pipeline: the nearest PostCSS config above the stylesheet (Tailwind v3/v4, autoprefixer), or Tailwind v4's compiler when it's wired through Vite. CSS modules work. Each component gets the global CSS its own app's entry imports, found from the nearest `package.json` above it: what its `index.html` loads, `app/layout.tsx`, `pages/_app`, `src/main.tsx`, the Electron renderer's or Wails frontend's `main.tsx`, font packages' CSS included. In a monorepo, each app's components get that app's styles and none of the others'.
- **The app's page.** A component draws on its app's own page: the classes and data attributes on `<html>` and `<body>` in its `index.html` or root layout (a dark theme, say), and the inline scripts in `index.html`'s `<head>` (the one that sets the theme before the first paint). So it sits on the app's background, not white.
- **Framework stand-ins.** `next/link`, `next/image`, `next/navigation` and `next/router` are replaced with plain elements and inert hooks. `next/headers`, `next/cache` and `next/font` get inert versions too. `"use server"` modules become stubs, so server code never reaches the browser.
- **Server code.** A module that imports a database driver or server SDK (`@libsql/client`, `pg`, `@prisma/client`, `stripe`…), `next/headers` or `server-only` is replaced by stand-ins for its exports. The component itself, and anything in `.mycelium/`, keeps its code. Other code keeps its own, and what it takes from a Node built-in with no browser version (`node:crypto`, `fs`, `child_process`…) is stood in for by name; `randomUUID`, `randomInt` and `randomBytes` run on the browser's Web Crypto. A stand-in can be called, awaited and read from at any depth. It reads as `""`, `0` or an empty list, and logs its first call (`[myc] src/lib/auth.currentViewer() runs on a server…`). So a server page draws its layout and static text, with empty data where the server would fill it in. Async server components are awaited in the browser, and screens get Next's `params`/`searchParams` promises. Desktop bridges (`window.api`, `window.electron`, Wails' `window.go`/`window.runtime`, Tauri's internals, and whatever an Electron preload exposes with `contextBridge`) log each call with its path, like `[myc] go.main.App.Greet Ana`, and resolve to `undefined`.
- **Fake data.** For components that load data from a backend, `.mycelium/setup.ts` runs before anything else: set `window.myApi = { … }` there, or render the component with sample data from an example file. A provider wrapper, CSS and setup go in `.mycelium/config.json`. `packages` gives the components under a folder their own; the longest folder holding the component wins, field by field over the top-level `render`:

```json
{
  "render": { "wrapper": "src/Providers.tsx#Providers", "css": ["src/app/globals.css"], "setup": [".mycelium/setup.ts"] },
  "packages": {
    "apps/desktop/frontend": { "render": { "setup": [".mycelium/desktop-setup.ts"], "wrapper": ".mycelium/Desktop.tsx#Desktop" } }
  }
}
```

Paths are from the project root. Leave `css` out to keep the one found from the app's entry.

React and the rest come from the project's own `node_modules`, from the package that owns each component: in a monorepo or a Wails app, a component's page is built beside the nearest `node_modules/react` above it (in that folder's `node_modules/.cache/myc-play/`), so install its dependencies first. Go terminal views and SwiftUI views don't render here: a browser can't run them. SwiftUI's live render is Xcode's canvas, and a view's `#Preview` blocks come with it in `myc show`.

## How it works

**Finding components.** The TypeScript adapter loads the project through its tsconfig (including `references`, which electron-vite and Tauri templates use) and treats any capitalized function, arrow function, `memo`/`forwardRef` call or `Component` class in a `.tsx`/`.jsx` file that returns JSX as a component. Next.js `app/**/page.tsx` and `pages/**` defaults are marked as screens, and `layout.tsx`, `_app` and `_document` as layouts. Tests, stories, `node_modules`, build output and `src-tauri` are skipped.

**Slicing.** From the root declaration, mycelium follows local declarations and imports, through barrel files and tsconfig `paths` aliases like `@/`, down to the files they come from, stopping at any other registered component. A file belongs to the component only if everything that imports it is also inside the component; formally, it's the largest such set. Anything imported from outside is listed as `shared`. Re-exports and tests don't count as importers, since passing a name along isn't using it. A bare `import "./x.css"` can't be tied to one declaration, so it joins a component only when it's the only component in its file. When a file holds several components, the root file is cut down to the lines its root actually reaches. `--pin` adds a file by hand when the graph can't see it.

**Following edits.** Each entry stores a fingerprint of its slice. Fingerprints are hashed from tokens, so formatting and comments don't count as changes. On every lookup the root is found again, the way git follows renamed files:

- `ok`: same root, same code.
- `changed`: same root, but the code changed. `show` says which files.
- `relinked`: the root is gone, but it was found as `moved` (same name, another file), `renamed` (same declaration body, new name) or `similar` (body at least 60% similar).
- `orphaned`: nothing matches well enough. Re-point it with `myc edit <slug> --root <file#Symbol>`.

Splitting a component into new files needs no relinking: the new files are traced from the root like the old ones.

**Go.** A Go package shares one scope across its files, so the Go adapter slices by declaration instead of by file. It parses with tree-sitter (embedded in the binary, no Go toolchain needed). In a package that imports Bubble Tea, Lip Gloss or Bubbles, a component is a type with a `View` method (a model with `Init` and `Update` too is a screen), or a function or method returning `string` that draws: its name ends in `view`, or it calls `Render`, `View`, `JoinVertical`/`JoinHorizontal` or `Place`. A type comes with all its methods. From there the slice follows package-level names, other local packages' names, and method calls whose receiver type it can follow through receivers, parameters, struct fields, `range` and `:=`. The same ownership rule applies per declaration: one belongs to the component only if everything that refers to it is inside, and the rest are listed as `shared` by `file#name`. A method's receiver isn't a reference, so `Model.chatView` doesn't drag in the whole model.

**Swift.** A Swift module's files share one scope too, so SwiftUI is sliced the same way, by declaration, with tree-sitter. A module is a target: `Sources/<Target>/` in a package, the folder beside the `.xcodeproj` in an app; test targets are skipped. A component is a top-level type conforming to `View` or `ViewModifier`. A type comes with its extensions, and with the `#Preview` blocks that show it, which serve as its examples (previews don't count as users of a view, the way tests don't). Names resolve file-private first, then module-wide, then through imported local modules; a member added to SwiftUI's own types, like `extension View { func freshness() }`, is found by its name where it's called. Views an `App`'s scene shows are screens, and `private`/`fileprivate` views are internal.

## Frameworks

One TypeScript adapter covers the React stacks: Next.js (app and pages routers, `@/` aliases), Electron (the renderer is where the JSX is, and electron-vite's split tsconfigs are followed) and Tauri (a Vite frontend, with the Rust side skipped). Plain Vite or CRA React projects work the same way.

Go is covered for terminal UIs and Wails. Bubble Tea apps get their models, sub-models and view functions as components; in a single-model app like most, the views are methods, so `Model.welcomeView` is registered on its own:

```console
$ myc scan
internal/ui/header.go#Model.header  component           → header
internal/ui/list.go#list            component           → list
internal/ui/model.go#Model          screen              → ui-model
```

A Wails app (a `wails.json` root) is both at once: its `frontend/` goes through the TypeScript adapter, and the Go methods a component calls through the generated `wailsjs/go/<package>/<Struct>` bindings join that component's slice, with the Go helpers only they use. Editing `Greet` in `app.go` shows up as a change to the frontend component that calls it. A repo with both a `go.mod` and a `package.json` gets both adapters side by side.

SwiftUI is covered in Swift packages (`Package.swift`) and Xcode apps (an `.xcodeproj` within two levels of the root), including an iOS app living inside a TypeScript repo: both adapters run side by side.

```console
$ myc show home-view --no-code
root     ios/Ruri/Views/HomeView.swift#HomeView:6
files    ios/Ruri/Views/HomeView.swift
         ios/Ruri/Views/Previews.swift:2,85-88
         ios/Ruri/Views/Rows.swift:1,19-147
         …
shared   ios/Ruri/Model/Status.swift#StatusProject
         ios/Ruri/RuriModel.swift#RuriModel
```

## Storage

Each component is one file, `.mycelium/components/<slug>.json`, holding its name, note, level, tags, aliases, root (`file` + `symbol`), pins, examples and last recorded fingerprint. Commit the directory: one file per component keeps merge conflicts rare and diffs readable. `.mycelium/config.json`, `.mycelium/setup.ts` and `.mycelium/examples/` hold playground settings and are worth committing too. `.mycelium/play/` is generated and `.mycelium/snapshots/` stays on this machine; both ignore themselves; a Wails app's generated entries go in `frontend/node_modules/.cache/myc-play/` instead, so React resolves from the frontend.

## As a library

```ts
import { findRoot, Library, openWorkspace, Store } from "mycelium";

const root = findRoot(process.cwd());
const lib = new Library(openWorkspace(root), new Store(root));

const dialog = lib.resolve("settings-dialog");
for (const chunk of dialog?.slice?.chunks ?? []) console.log(chunk.file, chunk.ranges ?? "whole file");
```

`Library` exposes `resolve`, `resolveAll`, `register`, `record` and `unregistered`, which the CLI is built on. A long-running process should open workspaces through `new Workspaces().get(root)` instead of `openWorkspace(root)`: it keeps each project's analysis and drops it when a file changes. `run(argv, { out, err, workspace: (root) => workspaces.get(root) })` runs any CLI command in-process that way.

`play(root, { port })` starts the playground in-process and returns `{ url, stop }`. A component's live render is at `${url}c/<slug>`.

## Limits

- TypeScript/JavaScript React, Go (Bubble Tea, Wails) and SwiftUI so far. Nested Swift types aren't components of their own; register the outer one.
- Go is read without a type checker. A method call on a value whose type it can't follow is linked to the one local type with that method name, if there's only one; calls through interfaces aren't followed.
- Roots that aren't components (a hook, a helper) can be registered and shown, but they don't relink after a rename.
- Global CSS selectors and anything wired up at runtime (dynamic imports by string, DI containers) aren't traced. Pin those files.
- The playground renders what a component can do in a browser. Data a component loads from a server comes back as an empty stand-in, and from the Electron main process or a Wails backend as `undefined`, unless `.mycelium/setup.ts` or an example fakes it. Page logic that needs real data to get past its first line can still fail, and says where in the frame. `next/font` fonts don't load.
- Examples are JSON, so functions nested inside props objects need an example file.

## Development

```sh
bun install
bun test
bun run typecheck
bun run build    # bin/myc
make grammars    # rebuild grammars/tree-sitter-swift.wasm (needs the tree-sitter CLI)
```

CI runs the same typecheck, tests and build on every push to `master` and every pull request (`.github/workflows/test.yml`).

The playground's own page draws from design tokens kept with [gusteau](https://github.com/justin06lee/gusteau) in `.gusteau/tokens.json`. `src/play-tokens.css` is generated from them (`gusteau export --out src/play-tokens.css`) and bundled into the binary; edit the tokens, not the file.

The Swift grammar is committed prebuilt because its npm package ships no wasm; `make grammars` rebuilds it from tree-sitter-swift 0.7.1 with a one-line fix to its scanner, whose zero-byte state allocation leaks between parses in wasm.
