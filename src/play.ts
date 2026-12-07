import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, watch, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { BunPlugin } from "bun";
import { ts } from "ts-morph";
import { wailsFrontend } from "./adapters/composite.ts";
import { Library } from "./engine.ts";
import { loadReview, reviewPath, type Said, say } from "./review.ts";
import { sheetOf, unrenderable } from "./sheet.ts";
import { loaderOf, type Snapshot, Snapshots } from "./snapshots.ts";
import { openWorkspace } from "./open.ts";
import { Store } from "./store.ts";
import { Styles } from "./styles.ts";
import TOKENS from "./play-tokens.css" with { type: "text" };
import SHEET from "./sheet.html" with { type: "text" };
import { changedSince } from "./workspaces.ts";
import type { Candidate, Config, Entry } from "./types.ts";

/** Where the generated entry modules go: inside the project, so its node_modules and tsconfig paths resolve. */
export const PLAY_DIR = ".mycelium/play";
const SKIP = new Set(["node_modules", "dist", "build", "out", "release", "target", "coverage", "src-tauri", "vendor"]);
const IGNORED = /(^|[\\/])(node_modules|\.git|\.next|dist|build|out|target|\.gusteau)([\\/]|$)|\.mycelium[\\/](play|snapshots)/;

/** What the project calls itself: its package.json's name, else its folder's. */
export function projectName(root: string): string {
  try {
    const name = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name;
    if (typeof name === "string" && name) return name;
  } catch {
    // No package.json, or one that doesn't parse.
  }
  return basename(root);
}

export function readConfig(root: string): Config {
  const path = join(root, ".mycelium", "config.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Config) : {};
}

/** Where an app loads its global CSS: Next.js layouts and _app, and Vite, Electron and Wails entries. */
const APP_ENTRIES = ["app/layout", "src/app/layout", "pages/_app", "src/pages/_app", "src/main", "src/index", "src/renderer/src/main", "frontend/src/main"];

/** The stylesheets the app's entry imports for their side effects, such as app/globals.css. */
export function globalCss(root: string): string[] {
  const found: string[] = [];
  for (const base of APP_ENTRIES) {
    const file = [".tsx", ".jsx", ".ts", ".js"].map((ext) => join(root, base + ext)).find(existsSync);
    if (!file) continue;
    for (const m of readFileSync(file, "utf8").matchAll(/^\s*import\s+["']([^"']+\.(?:css|scss|sass|less))["']/gm)) {
      const spec = m[1]!;
      if (!spec.startsWith(".")) continue;
      const path = resolve(dirname(file), spec);
      if (existsSync(path)) found.push(relative(root, path).split(sep).join("/"));
    }
  }
  return [...new Set(found)];
}

/** The render settings with defaults filled in: global CSS from the app's entry, setup from .mycelium/setup.ts(x). */
export function renderConfig(root: string): Config {
  const config = readConfig(root);
  const setup = [".mycelium/setup.ts", ".mycelium/setup.tsx", ".mycelium/setup.js"].filter((f) => existsSync(join(root, f)));
  return {
    ...config,
    render: { ...config.render, css: config.render?.css ?? globalCss(root), setup: config.render?.setup ?? setup.slice(0, 1) },
  };
}

/** Where `name` resolves from the first of `dirs` that has it. */
function resolveIn(name: string, dirs: string[]): string | undefined {
  for (const dir of dirs) {
    try {
      return Bun.resolveSync(name, dir);
    } catch {
      // Try the next place.
    }
  }
  return undefined;
}

interface Alias {
  pattern: RegExp;
  targets: string[];
  base: string;
}

/**
 * Path aliases from the tsconfigs the root one references. Bun reads the root tsconfig's paths itself, but
 * Vite and Electron templates keep theirs in a referenced tsconfig.web.json or tsconfig.app.json.
 */
export function referencedAliases(root: string): Alias[] {
  const read = (file: string) => (existsSync(file) ? ts.readConfigFile(file, ts.sys.readFile).config : undefined);
  const references: { path: string }[] = read(join(root, "tsconfig.json"))?.references ?? [];
  const aliases: Alias[] = [];
  for (const ref of references) {
    const path = resolve(root, ref.path);
    const file = path.endsWith(".json") ? path : join(path, "tsconfig.json");
    const options = read(file)?.compilerOptions ?? {};
    const base = resolve(dirname(file), options.baseUrl ?? ".");
    for (const [key, targets] of Object.entries((options.paths ?? {}) as Record<string, string[]>)) {
      const pattern = new RegExp(`^${key.replace(/[.+?^${}()|[\]\\/]/g, "\\$&").replace("*", "(.*)")}$`);
      aliases.push({ pattern, targets, base });
    }
  }
  return aliases;
}

function aliases(list: Alias[]): BunPlugin {
  return {
    name: "myc-aliases",
    setup(build) {
      if (list.length === 0) return;
      build.onResolve({ filter: new RegExp(list.map((a) => a.pattern.source).join("|")) }, (args) => {
        for (const a of list) {
          const m = args.path.match(a.pattern);
          if (!m) continue;
          for (const target of a.targets) {
            const path = resolveIn(join(a.base, target.replace("*", m[1] ?? "")), [a.base]);
            if (path) return { path };
          }
        }
        return undefined;
      });
    },
  };
}

/** Runs the project's own stylesheets through its pipeline; CSS modules keep their scoped names. */
function stylesheets(styles: Styles, overlay?: Overlay): BunPlugin {
  return {
    name: "myc-styles",
    setup(build) {
      build.onLoad({ filter: /\.css$/ }, async (args) => {
        if (/[\\/]node_modules[\\/]/.test(args.path)) return undefined;
        const css = await styles.process(overlay?.text(args.path) ?? (await Bun.file(args.path).text()), args.path);
        return css === undefined ? undefined : { contents: css, loader: "css" };
      });
    },
  };
}

/** `file#Symbol` as an import of `as` from the entry module, which is `up` below the root. */
function importOf(spec: string, as: string, isDefault: boolean, up: string): string {
  const at = spec.lastIndexOf("#");
  const file = at < 0 ? spec : spec.slice(0, at);
  const symbol = at < 0 ? "default" : spec.slice(at + 1);
  const from = JSON.stringify(`${up}/${file}`);
  return isDefault || symbol === "default" ? `import ${as} from ${from};` : `import { ${symbol} as ${as} } from ${from};`;
}

/**
 * The module that renders one component: every example, inside the project's wrapper, each behind an error
 * boundary. Examples are the entry's prop sets plus the named exports of .mycelium/examples/<slug>.tsx.
 * `up` is the way from the entry's folder back to the root.
 */
export function entrySource(
  root: string,
  entry: Entry,
  target: Pick<Candidate, "symbol" | "default" | "kind"> & { callbacks?: string[] },
  config: Config,
  up = "../..",
): string {
  const wrapper = config.render?.wrapper;
  const fileExamples = existsSync(join(root, ".mycelium", "examples", `${entry.slug}.tsx`));
  return `// Generated by myc play for ${entry.slug}; rewritten on every render.
${(config.render?.setup ?? []).map((m) => `import ${JSON.stringify(`${up}/${m}`)};`).join("\n")}
import * as React from "react";
import { createRoot } from "react-dom/client";
${importOf(`${entry.root.file}#${target.symbol}`, "Component", target.default, up)}
${wrapper ? importOf(wrapper, "Wrapper", false, up) : "const Wrapper = React.Fragment;"}
${(config.render?.css ?? []).map((css) => `import ${JSON.stringify(`${up}/${css}`)};`).join("\n")}
${fileExamples ? `import * as file from ${JSON.stringify(`${up}/.mycelium/examples/${entry.slug}.tsx`)};` : "const file = {};"}

// Next.js hands screens their params and searchParams as promises that also read as plain objects.
const screen = ${target.kind !== "component"};
const settled = (value = {}) => Object.assign(Promise.resolve(value), value);
// Function props an example leaves out are filled with ones that log their calls.
const callbacks = Object.fromEntries(
  ${JSON.stringify(target.callbacks ?? [])}.map((name) => [name, (...args) => console.info(${JSON.stringify(`${entry.slug} ·`)}, name, ...args)]),
);
const propsOf = (example = {}) => {
  const p = { ...callbacks, ...example };
  return screen ? { ...p, params: settled(p.params), searchParams: settled(p.searchParams) } : p;
};

// React renders async components (server components) only on a server, so they're awaited here instead.
function Awaited({ props }) {
  const [state, setState] = React.useState(null);
  React.useEffect(() => {
    Promise.resolve(Component(props)).then((element) => setState({ element }), (error) => setState({ error }));
  }, []);
  if (state?.error) throw state.error;
  return state?.element ?? null;
}
const show = (p) => {
  const props = propsOf(p);
  return Component.constructor?.name === "AsyncFunction" ? <Awaited props={props} /> : <Component {...props} />;
};

const examples = [
  ...${JSON.stringify(entry.examples ?? [])}.map((e) => ({ name: e.name, render: () => show(e.props) })),
  ...Object.entries(file)
    .filter(([, Example]) => typeof Example === "function")
    .map(([name, Example]) => ({ name, render: () => <Example /> })),
];
if (examples.length === 0) examples.push({ name: "default", render: () => show({}) });

class Boundary extends React.Component {
  state = { error: null };
  static getDerivedStateFromError(error) {
    return { error };
  }
  render() {
    if (!this.state.error) return this.props.children;
    return <pre className="myc-error">{String(this.state.error?.stack ?? this.state.error)}</pre>;
  }
}

const only = new URLSearchParams(location.search).get("example");
const shown = only ? examples.filter((e) => e.name === only) : examples;
createRoot(document.getElementById("root")).render(
  <Wrapper>
    {shown.length === 0 ? <pre className="myc-error">no example named {only}</pre> : null}
    {shown.map((e) => (
      <section key={e.name} data-example={e.name} className="myc-example">
        {shown.length > 1 ? <div className="myc-label">{e.name}</div> : null}
        <Boundary>{e.render()}</Boundary>
      </section>
    ))}
  </Wrapper>,
);
`;
}

/** Framework modules that only work inside their own runtime, replaced by inert stand-ins. */
const STUBS: Record<string, string> = {
  "next/link": `import * as React from "react";
export default React.forwardRef(function Link({ href, prefetch, replace, scroll, shallow, passHref, legacyBehavior, locale, ...props }, ref) {
  return React.createElement("a", { ref, href: typeof href === "string" ? href : (href?.pathname ?? "#"), ...props });
});`,
  "next/image": `import * as React from "react";
export default function Image({ src, fill, priority, quality, placeholder, blurDataURL, loader, unoptimized, ...props }) {
  const style = fill ? { position: "absolute", inset: 0, width: "100%", height: "100%", ...props.style } : props.style;
  return React.createElement("img", { ...props, src: typeof src === "string" ? src : src?.src, style });
}`,
  "next/navigation": `const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
export const useRouter = () => router;
export const usePathname = () => "/";
export const useSearchParams = () => new URLSearchParams(location.search);
export const useParams = () => ({});
export const useSelectedLayoutSegment = () => null;
export const useSelectedLayoutSegments = () => [];
export function redirect() {}
export function permanentRedirect() {}
export function notFound() {}`,
  "next/router": `const router = { pathname: "/", route: "/", asPath: "/", query: {}, isReady: true, push: async () => true, replace: async () => true, back() {}, reload() {}, prefetch: async () => {}, events: { on() {}, off() {}, emit() {} } };
export const useRouter = () => router;
export default router;`,
  "server-only": "",
  "client-only": "",
};

/** The names a module exports, read from its text: enough for the plain exports server action files use. */
function exportNames(code: string): string[] {
  const names = new Set<string>();
  for (const m of code.matchAll(/export\s+(?:async\s+)?function\s*\*?\s*([\w$]+)|export\s+(?:const|let|var)\s+([\w$]+)/g)) names.add((m[1] ?? m[2])!);
  for (const m of code.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of m[1]!.split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name && name !== "type" && !part.trim().startsWith("type ")) names.add(name);
    }
  }
  if (/export\s+default\b/.test(code)) names.add("default");
  return [...names];
}

const USE_SERVER = /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*["']use server["']/;

/**
 * An approved version of the code laid over the project: its files as the snapshot holds them, by absolute path.
 * Everything else (node_modules, files the snapshot doesn't hold) comes from disk as usual.
 */
export interface Overlay {
  text(abs: string): string | undefined;
  /** A relative import the old code makes to a file that's gone now, found among the snapshot's files. */
  resolve(spec: string, importer: string): string | undefined;
}

export function overlayOf(root: string, snapshots: Snapshots, snap: Snapshot): Overlay {
  // Bun hands plugins real paths (/private/var/… for /var/…), so the files are known by both.
  const real = realpathSync(root);
  const files = new Map(Object.keys(snap.files).flatMap((f) => [[resolve(root, f), f], [resolve(real, f), f]] as [string, string][]));
  const EXTS = ["", ".tsx", ".ts", ".jsx", ".js", ".css", "/index.tsx", "/index.ts", "/index.jsx", "/index.js"];
  return {
    text: (abs) => {
      const f = files.get(abs);
      return f === undefined ? undefined : snapshots.bytes(snap, f)?.toString("utf8");
    },
    resolve: (spec, importer) => {
      const base = resolve(dirname(importer), spec);
      if (EXTS.some((e) => existsSync(base + e))) return undefined;
      return EXTS.map((e) => base + e).find((p) => files.has(p));
    },
  };
}

/** Lays an overlay's files over the project: the ones no other plugin loads (JSON, SVG, text), and gone files it imports. */
function overlaid(overlay: Overlay): BunPlugin {
  return {
    name: "myc-overlay",
    setup(build) {
      build.onResolve({ filter: /^\.\.?\// }, (args) => {
        const path = args.importer ? overlay.resolve(args.path, args.importer) : undefined;
        return path ? { path } : undefined;
      });
      build.onLoad({ filter: /\.(json|svg|txt|md|html)$/ }, (args) => {
        const text = overlay.text(args.path);
        return text === undefined ? undefined : { contents: text, loader: loaderOf(args.path) === "json" ? "json" : "text" };
      });
    },
  };
}

/** The stand-in for a framework module, as a file beside the entry, so the React it imports is the entry's. */
const stubFile = (dir: string, name: string) => join(dir, "stubs", `${name.replace(/[^\w-]/g, "-")}.jsx`);

function writeStubs(dir: string): void {
  mkdirSync(join(dir, "stubs"), { recursive: true });
  for (const [name, code] of Object.entries(STUBS)) {
    const path = stubFile(dir, name);
    const text = code || "export {};";
    if (!existsSync(path) || readFileSync(path, "utf8") !== text) writeFileSync(path, text);
  }
}

function stubs(dir: string, overlay?: Overlay): BunPlugin {
  return {
  name: "myc-stubs",
  setup(build) {
    // Server actions run on the server: the browser gets functions that only say so, and none of their imports.
    build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
      if (/[\\/]node_modules[\\/]/.test(args.path)) return undefined;
      const old = overlay?.text(args.path);
      const code = old ?? (await Bun.file(args.path).text());
      if (!USE_SERVER.test(code)) return old === undefined ? undefined : { contents: old, loader: loaderOf(args.path) as "tsx" };
      const action = (name: string) =>
        `async () => { console.warn(${JSON.stringify(`${name} is a server action; it doesn't run in the playground`)}); }`;
      const contents = exportNames(code)
        .map((n) => (n === "default" ? `export default ${action(n)};` : `export const ${n} = ${action(n)};`))
        .join("\n");
      return { contents, loader: "js" };
    });
    const names = Object.keys(STUBS).map((n) => n.replace(/[/-]/g, "\\$&"));
    build.onResolve({ filter: new RegExp(`^(${names.join("|")})$`) }, (args) => ({ path: stubFile(dir, args.path) }));
  },
  };
}

/** Desktop bridges (Electron preload, Wails, Tauri) don't exist in a browser: calls resolve to nothing. */
/** The names an Electron preload exposes on window, read from its contextBridge.exposeInMainWorld calls. */
export function bridges(root: string): string[] {
  const names = new Set(["api", "electron", "go", "runtime"]);
  const walk = (dir: string, depth: number, inPreload: boolean) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (d.name.startsWith(".") || SKIP.has(d.name)) continue;
      const path = join(dir, d.name);
      const preload = inPreload || /preload/i.test(d.name);
      if (d.isDirectory() && depth < 5) walk(path, depth + 1, preload);
      else if (d.isFile() && preload && /\.[cm]?[jt]s$/.test(d.name)) {
        for (const m of readFileSync(path, "utf8").matchAll(/exposeInMainWorld\(\s*["'`]([\w$]+)["'`]/g)) names.add(m[1]!);
      }
    }
  };
  walk(root, 0, false);
  return [...names];
}

const SHIM = (names: string[]) => `(() => {
  // Calls are logged with their path, such as go.main.App.Greet("Ana"), and resolve to nothing.
  const deep = (path) => new Proxy(function () {}, {
    get: (_, k) => (k === "then" ? undefined : k === Symbol.toPrimitive ? () => "" : deep(path + "." + String(k))),
    apply: (_, __, args) => (console.info("[myc]", path, ...args), Promise.resolve(undefined)),
  });
  for (const k of ${JSON.stringify(names)}) if (!(k in window)) window[k] = deep(k);
  window.process ??= { env: { NODE_ENV: "development" } };
  window.__TAURI_INTERNALS__ ??= { invoke: () => Promise.resolve(null), transformCallback: () => 0, metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } } };
})();`;

// The page around one rendered component. Its values are literal on purpose: custom properties set here would leak
// into the component's own stylesheet, which may use the same names. gusteau-ignore-start
const PAGE_CSS = `body{margin:0;padding:24px;font-family:system-ui,sans-serif}
.myc-example+.myc-example{margin-top:24px}
.myc-label{font:12px ui-monospace,monospace;color:#888;margin-bottom:8px}
.myc-error{font:12px/1.5 ui-monospace,monospace;color:#c0392b;white-space:pre-wrap;margin:0}`;
// gusteau-ignore-end

/**
 * Reports the page's height to an embedding page, so iframes can fit their content, and whether the component drew
 * anything: an example whose content has no size and no text is empty. A build error or a crash isn't.
 */
const RESIZE = (slug: string, at?: string) => `const drawn = () => [...document.querySelectorAll("#root .myc-example")].some((s) =>
  [...s.childNodes].some((n) => n.nodeType === 3 ? n.textContent.trim() !== "" : !n.classList?.contains("myc-label") && (n.getBoundingClientRect().width > 0 || n.getBoundingClientRect().height > 0)));
const report = () => parent.postMessage({ myc: { slug: ${JSON.stringify(slug)}, at: ${JSON.stringify(at ?? "")}, height: Math.ceil(document.body.getBoundingClientRect().height), empty: !drawn() && !document.querySelector(".myc-error") } }, "*");
new ResizeObserver(report).observe(document.body);
new MutationObserver(report).observe(document.body, { childList: true, subtree: true });
new EventSource("/events").onmessage = () => location.reload();`;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot" }[c]};`);

interface Build {
  files: Map<string, Blob>;
  css: string[];
}

export interface Playground {
  url: string;
  stop(): void;
}

/** Serves every registered component, rendered live from the code with its examples, rebuilt on each request. */
export function play(root: string, opts: { port?: number; hostname?: string } = {}): Playground {
  const store = new Store(root);
  let library: Library | undefined;
  // When the code was last read: an event for a file written before then is already in what was served.
  let read = Date.now();
  const lib = () => {
    if (!library) {
      read = Date.now();
      library = new Library(openWorkspace(root), store);
    }
    return library;
  };
  const builds = new Map<string, Build>();
  const styles = new Styles(root);
  const paths = referencedAliases(root);
  const shim = SHIM(bridges(root));
  // Entries import React from where the components get it: a Wails frontend has its own node_modules.
  const frontend = wailsFrontend(root);
  /**
   * Where a component's entry module goes: beside the React it uses. In a monorepo (or a Wails app) React lives in
   * the package that owns the component, not at the root, and the entry's own imports (react, react-dom/client, the
   * JSX runtime) resolve from where the entry is. The nearest folder above the component with node_modules/react
   * gets it, in its node_modules/.cache; the root keeps .mycelium/play.
   */
  const entryDir = (file: string): string => {
    for (let d = dirname(resolve(root, file)); d === root || d.startsWith(root + sep); d = dirname(d)) {
      if (existsSync(join(d, "node_modules", "react"))) return d === root ? join(root, PLAY_DIR) : join(d, "node_modules", ".cache", "myc-play");
      if (d === root) break;
    }
    return frontend ? join(root, frontend, "node_modules", ".cache", "myc-play") : join(root, PLAY_DIR);
  };
  const listeners = new Set<ReadableStreamDefaultController>();
  const snapshots = new Snapshots(root);
  // Notes and pictures typed on the sheet aren't code: writing them mustn't reload every frame.
  const reviewDir = () => dirname(reviewPath(root));
  const isReviewFile = (file: string) => {
    const abs = resolve(root, file);
    return abs === reviewPath(root) || abs.startsWith(join(reviewDir(), "shots") + sep);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const watcher = watch(root, { recursive: true }, (_event, file) => {
    if ((file && (IGNORED.test(file) || isReviewFile(file))) || !changedSince(root, file, read)) return;
    library = undefined;
    clearTimeout(timer);
    timer = setTimeout(() => {
      for (const c of listeners) c.enqueue("data: change\n\n");
    }, 80);
  });

  /** Files a render loads besides what its root imports: global CSS, setup, the wrapper, the example file. */
  function renderInputs(slug: string): string[] {
    const cfg = renderConfig(root).render ?? {};
    const wrapper = cfg.wrapper?.split("#")[0];
    const examples = `.mycelium/examples/${slug}.tsx`;
    return [...(cfg.css ?? []), ...(cfg.setup ?? []), ...(wrapper ? [wrapper] : []), ...(existsSync(join(root, examples)) ? [examples] : [])];
  }

  /** Bundles one component, as it is or as an approved snapshot holds it; a string is the reason it can't render. */
  async function build(slug: string, at?: string): Promise<Build | string> {
    const r = lib().resolve(slug);
    if (!r) return `no component named ${slug}`;
    const why = unrenderable(lib(), r);
    if (why) return why;
    const snap = at ? snapshots.get(at) : undefined;
    if (at && !snap) return `no snapshot ${at} on this machine`;
    const c = lib()
      .allCandidates()
      .find((c) => c.file === r.root.file && c.symbol === r.root.symbol)!;
    const dir = entryDir(r.root.file);
    const up = relative(dir, root).split(sep).join("/");
    mkdirSync(dir, { recursive: true });
    if (!existsSync(join(dir, ".gitignore"))) writeFileSync(join(dir, ".gitignore"), "*\n");
    writeStubs(dir);
    const path = join(dir, `${slug}.tsx`);
    const callbacks = (lib().ws.props?.(r.root) ?? []).filter((p) => p.callable).map((p) => p.name);
    const source = entrySource(root, { ...r.entry, root: r.root }, { ...c, callbacks }, renderConfig(root), up);
    if (!existsSync(path) || readFileSync(path, "utf8") !== source) writeFileSync(path, source);
    const overlay = snap && overlayOf(root, snapshots, snap);
    try {
      const out = await Bun.build({
        entrypoints: [path],
        target: "browser",
        naming: { entry: "[name].[ext]", chunk: "[name]-[hash].[ext]", asset: "[name]-[hash].[ext]" },
        publicPath: `/out/${at ? `${slug}@${at}` : slug}/`,
        define: { "process.env.NODE_ENV": '"development"' },
        jsx: { runtime: "automatic" },
        plugins: [...(overlay ? [overlaid(overlay)] : []), stubs(dir, overlay), aliases(paths), stylesheets(styles, overlay)],
        throw: false,
      });
      if (!out.success) return out.logs.map((l) => String(l)).join("\n");
      const files = new Map(out.outputs.map((o) => [o.path.split(/[\\/]/).pop()!, o as Blob]));
      return { files, css: [...files.keys()].filter((f) => f.endsWith(".css")) };
    } catch (err) {
      return err instanceof AggregateError ? err.errors.map(String).join("\n") : String(err);
    }
  }

  async function page(slug: string, at?: string): Promise<Response> {
    const key = at ? `${slug}@${at}` : slug;
    const b = await build(slug, at);
    if (typeof b !== "string") builds.set(key, b);
    const head = typeof b === "string" ? "" : b.css.map((f) => `<link rel="stylesheet" href="/out/${key}/${f}">`).join("");
    const body =
      typeof b === "string"
        ? `<pre class="myc-error">${esc(b)}</pre>`
        : `<div id="root"></div><script type="module" src="/out/${key}/${slug}.js"></script>`;
    return html(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(slug)}</title>
<style>${PAGE_CSS}</style><script>${shim}</script>${head}</head><body>${body}<script>${RESIZE(slug, at)}</script></body></html>`);
  }

  /** The sheet as data, for the page and for a harness drawing its own. */
  function sheet() {
    return sheetOf(root, lib(), snapshots, { name: projectName(root), css: renderConfig(root).render?.css ?? [] });
  }

  /** What the user says on an item; an approval of a component keeps a snapshot of it as it is. */
  function said(id: string, body: Said) {
    const snap = body.verdict === "approve" && store.get(id) ? snapshots.take(lib(), id, renderInputs(id)) : undefined;
    return say(root, id, body, snap?.id);
  }

  /** Keep new: approve what it is now. Keep old: put its own files back as approved; shared ones are left, and said. */
  function keep(id: string, which: string) {
    if (which === "new") return { review: said(id, { verdict: "approve", text: "Kept the new version." }) };
    const approved = loadReview(root).items[id]?.approved;
    const snap = approved && snapshots.get(approved.snapshot);
    if (!snap) return { error: `${id} has no approved version on this machine` };
    const { restored, skipped } = snapshots.restore(snap);
    library = undefined;
    const text = [
      `Kept the approved version${restored.length ? `: put back ${restored.join(", ")}` : ""}.`,
      ...(skipped.length ? [`Not put back, since other code shares them: ${skipped.join(", ")}.`] : []),
    ].join(" ");
    return { review: say(root, id, { text }), restored, skipped };
  }

  /** The design sheet: drawn in the browser from /api/sheet, its frame in the playground's own tokens. */
  function index(): Response {
    return html((SHEET as unknown as string).replace("/*TOKENS*/", TOKENS));
  }

  const serve = (port: number) =>
    Bun.serve({
      port,
      hostname: opts.hostname ?? "localhost",
      idleTimeout: 0,
      fetch,
    });

  async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const { pathname } = url;
    if (pathname === "/") return index();
    if (pathname === "/api/components") {
      return Response.json(
        store.all().map((e) => ({
          slug: e.slug,
          name: e.name,
          note: e.note,
          url: new URL(`/c/${e.slug}`, req.url).href,
          examples: (e.examples ?? []).map((x) => x.name),
        })),
      );
    }
    if (pathname === "/events") {
      let self: ReadableStreamDefaultController;
      return new Response(
        new ReadableStream({
          start: (c) => void listeners.add((self = c)),
          cancel: () => void listeners.delete(self),
        }),
        { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
      );
    }
    if (pathname === "/api/sheet") return Response.json(sheet());
    if (pathname === "/api/design/review") {
      if (req.method !== "POST") return Response.json(loadReview(root));
      const body = (await req.json().catch(() => ({}))) as Said & { id?: unknown };
      if (typeof body.id !== "string" || !body.id) return Response.json({ ok: false, error: "which item?" }, { status: 400 });
      return Response.json(said(body.id, body));
    }
    if (pathname === "/api/design/keep" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { id?: unknown; keep?: unknown };
      if (typeof body.id !== "string" || (body.keep !== "new" && body.keep !== "old")) {
        return Response.json({ ok: false, error: "keep takes an id and new or old" }, { status: 400 });
      }
      const r = keep(body.id, body.keep);
      return Response.json(r, { status: "error" in r ? 409 : 200 });
    }
    if (pathname === "/api/design/shot") {
      const name = url.searchParams.get("name") ?? "";
      const f = /^shots\/[a-z0-9.-]+$/i.test(name) ? Bun.file(join(dirname(reviewPath(root)), name)) : undefined;
      return f && (await f.exists()) ? new Response(f) : new Response("no such picture", { status: 404 });
    }
    const c = pathname.match(/^\/c\/([a-z0-9-]+)$/);
    if (c) return page(c[1]!, url.searchParams.get("at") ?? undefined);
    const o = pathname.match(/^\/out\/([a-z0-9@-]+)\/([^/]+)$/);
    const file = o && builds.get(o[1]!)?.files.get(o[2]!);
    if (file) return new Response(file, { headers: { "cache-control": "no-store" } });
    return new Response("not found", { status: 404 });
  }

  // 4777 unless asked otherwise; when it's taken (another playground), any free port.
  let server: ReturnType<typeof serve>;
  try {
    server = serve(opts.port ?? 4777);
  } catch (err) {
    if (opts.port !== undefined) {
      watcher.close();
      throw err;
    }
    server = serve(0);
  }

  return {
    url: server.url.href,
    stop() {
      watcher.close();
      clearTimeout(timer);
      for (const c of listeners) c.close();
      styles.stop();
      server.stop(true);
    },
  };
}

function html(body: string): Response {
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
}
