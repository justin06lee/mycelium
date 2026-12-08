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
import type { Candidate, Config, Entry, Render } from "./types.ts";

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
const LAYOUTS = ["app/layout", "src/app/layout"];
/** Where a stylesheet pipeline is configured; the Styles worker reads the same names. */
const POSTCSS = ["postcss.config.mjs", "postcss.config.js", "postcss.config.cjs", "postcss.config.ts", ".postcssrc.json", ".postcssrc"];
const CODE_EXTS = [".tsx", ".jsx", ".ts", ".js"];
const posix = (path: string) => path.split(sep).join("/");

/**
 * The package a file belongs to: the nearest folder above it with a package.json, up to the root. In a monorepo
 * each app has its own entry, stylesheets and theme.
 */
export function packageOf(root: string, file: string): string {
  for (let d = dirname(resolve(root, file)); d.startsWith(root + sep); d = dirname(d)) {
    if (existsSync(join(d, "package.json"))) return d;
  }
  return root;
}

/** The app's entry modules in `pkg`: what its index.html loads (Vite, Wails), then the usual entry files. */
function appEntries(pkg: string): string[] {
  const html = join(pkg, "index.html");
  const fromHtml = existsSync(html)
    ? [...readFileSync(html, "utf8").matchAll(/<script\b[^>]*\bsrc=["']\/?([^"':]+\.[jt]sx?)["']/g)].map((m) => join(pkg, m[1]!))
    : [];
  const usual = APP_ENTRIES.map((base) => CODE_EXTS.map((ext) => join(pkg, base + ext)).find(existsSync));
  return [...new Set([...fromHtml, ...usual].filter((f): f is string => !!f && existsSync(f)))];
}

/** A package's stylesheet as a file in the nearest node_modules that has it, such as @fontsource/inter/400.css. */
function packageFile(root: string, from: string, spec: string): string | undefined {
  for (let d = from; d === root || d.startsWith(root + sep); d = dirname(d)) {
    const path = join(d, "node_modules", spec);
    if (existsSync(path)) return path;
    if (d === root) break;
  }
  return undefined;
}

/**
 * The stylesheets the app's entry imports for their side effects, such as app/globals.css or a font package's CSS,
 * from the root: the app in `pkg` (a package in a monorepo), else the one at the root.
 */
export function globalCss(root: string, pkg = root): string[] {
  const found: string[] = [];
  for (const file of appEntries(pkg)) {
    for (const m of readFileSync(file, "utf8").matchAll(/^\s*import\s+["']([^"']+\.(?:css|scss|sass|less))["']/gm)) {
      const spec = m[1]!;
      const path = spec.startsWith(".") ? resolve(dirname(file), spec) : packageFile(root, dirname(file), spec);
      if (path && existsSync(path)) found.push(posix(relative(root, path)));
    }
  }
  if (found.length === 0 && pkg !== root) return globalCss(root);
  return [...new Set(found)];
}

/** How the app's own page starts: the attributes on its <html> and <body>, and the scripts in its <head>. */
export interface Frame {
  html: Record<string, string>;
  body: Record<string, string>;
  /** Inline scripts from index.html's <head>, such as the one that sets the theme before the first paint. */
  scripts: string[];
}

const KEPT_ATTR = /^(class|className|style|data-[\w-]+)$/;

/** The attributes an index.html tag sets: its class, style and data-*. */
function htmlAttrs(tag: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of (tag ?? "").matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) if (KEPT_ATTR.test(m[1]!)) out[m[1]!] = m[2] ?? m[3]!;
  return out;
}

/** The literal attributes a JSX tag sets (className="dark", data-theme={"dark"}); expressions are left out. */
function jsxAttrs(code: string, tag: string): Record<string, string> {
  const at = code.search(new RegExp(`<${tag}[\\s>]`));
  if (at < 0) return {};
  // The tag runs to the first > outside braces and quotes.
  let depth = 0;
  let quote = "";
  let end = at + tag.length + 1;
  for (; end < code.length; end++) {
    const ch = code[end]!;
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === ">" && depth === 0) break;
  }
  const out: Record<string, string> = {};
  const text = code.slice(at, end);
  for (const m of text.matchAll(/\s([\w-]+)=(?:"([^"]*)"|'([^']*)'|\{\s*(?:"([^"]*)"|'([^']*)'|`([^`$]*)`)\s*\})/g)) {
    const name = m[1] === "className" ? "class" : m[1]!;
    if (name !== "style" && KEPT_ATTR.test(name)) out[name] = m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6]!;
  }
  return out;
}

/**
 * The app's page as it starts, so a component draws on the app's background in the app's theme: read from the
 * package's index.html (Vite, Wails, Electron) or its root layout (Next.js).
 */
export function frameOf(root: string, pkg = root): Frame {
  const html = join(pkg, "index.html");
  if (existsSync(html)) {
    const text = readFileSync(html, "utf8").replace(/<!--[\s\S]*?-->/g, "");
    const head = text.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? "";
    const scripts = [...head.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
      .filter(([, attrs]) => !/\bsrc=/.test(attrs!) && (!/\btype=/.test(attrs!) || /\btype=["']?(text\/javascript|application\/javascript)/.test(attrs!)))
      .map(([, , code]) => code!.trim())
      .filter(Boolean);
    return { html: htmlAttrs(text.match(/<html\b([^>]*)>/i)?.[1]), body: htmlAttrs(text.match(/<body\b([^>]*)>/i)?.[1]), scripts };
  }
  const layout = LAYOUTS.flatMap((base) => CODE_EXTS.map((ext) => join(pkg, base + ext))).find(existsSync);
  if (layout) {
    const code = readFileSync(layout, "utf8");
    return { html: jsxAttrs(code, "html"), body: jsxAttrs(code, "body"), scripts: [] };
  }
  return pkg === root ? { html: {}, body: {}, scripts: [] } : frameOf(root);
}

/**
 * The render settings with defaults filled in: global CSS from the app's entry, setup from .mycelium/setup.ts(x).
 * Given a component's file, the defaults come from the app in the package that owns it.
 */
export function renderConfig(root: string, file?: string): Config {
  const config = readConfig(root);
  const setup = [".mycelium/setup.ts", ".mycelium/setup.tsx", ".mycelium/setup.js"].filter((f) => existsSync(join(root, f)));
  const pkg = file ? packageOf(root, file) : root;
  const render = { ...config.render, ...(file ? scopedRender(config, file) : {}) };
  return {
    ...config,
    render: { ...render, css: render.css ?? globalCss(root, pkg), setup: render.setup ?? setup.slice(0, 1) },
  };
}

/** The render settings `config.packages` gives the longest folder holding `file`, if any. */
function scopedRender(config: Config, file: string): Render {
  const path = posix(file);
  let best: { length: number; render: Render } | undefined;
  for (const [key, value] of Object.entries(config.packages ?? {})) {
    const folder = key.replace(/^\.\/|\/+$/g, "").replace(/^\.$/, "");
    const holds = folder === "" || path.startsWith(folder + "/");
    if (holds && (!best || folder.length > best.length)) best = { length: folder.length, render: value.render ?? {} };
  }
  return best?.render ?? {};
}

/** Every app's global CSS in the project, for the sheet's tokens: what's configured, else each component's app's. */
export function allGlobalCss(root: string, files: string[]): string[] {
  return [...new Set([undefined, ...files].flatMap((f) => renderConfig(root, f).render?.css ?? []))];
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

/**
 * Runs the project's own stylesheets through their package's pipeline (in a monorepo each app has its own PostCSS
 * or Tailwind setup); CSS modules keep their scoped names.
 */
function stylesheets(styles: (file: string) => Styles, overlay?: Overlay): BunPlugin {
  return {
    name: "myc-styles",
    setup(build) {
      build.onLoad({ filter: /\.css$/ }, async (args) => {
        if (/[\\/]node_modules[\\/]/.test(args.path)) return undefined;
        const css = await styles(args.path).process(overlay?.text(args.path) ?? (await Bun.file(args.path).text()), args.path);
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
  "next/headers": `const settled = (value) => Object.assign(Promise.resolve(value), value);
const jar = { get() {}, getAll: () => [], has: () => false, set() {}, delete() {}, toString: () => "" };
const list = new Headers();
export const cookies = () => settled(jar);
export const headers = () => Object.assign(Promise.resolve(list), { get: (k) => list.get(k), has: (k) => list.has(k), entries: () => list.entries(), forEach: (f) => list.forEach(f) });
export const draftMode = () => settled({ isEnabled: false, enable() {}, disable() {} });`,
  "next/cache": `export function revalidatePath() {}
export function revalidateTag() {}
export function updateTag() {}
export function refresh() {}
export function unstable_noStore() {}
export function cacheLife() {}
export function cacheTag() {}
export const unstable_cache = (fn) => fn;`,
  "server-only": "",
  "client-only": "",
};

/** The names a module exports, read from its text: enough for the plain exports server code uses. */
function exportNames(code: string): string[] {
  const names = new Set<string>();
  for (const m of code.matchAll(/export\s+(?:declare\s+)?(?:async\s+)?(?:function\s*\*?|class|(?:const\s+)?enum)\s*([\w$]+)|export\s+(?:const|let|var)\s+([\w$]+)/g)) names.add((m[1] ?? m[2])!);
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

/** Node built-ins only a server has a use for: project code that imports one runs on a server. */
export const SERVER_BUILTIN =
  /^(?:node:)?(?:fs|fs\/promises|child_process|net|tls|dns|dns\/promises|crypto|http|https|http2|os|worker_threads|cluster|dgram|readline|module|async_hooks|perf_hooks|v8|inspector|repl|sqlite)$|^bun(?::[\w-]+)?$/;
/** Packages that only work on a server (database drivers, server SDKs), and the modules that mark code as server-only. */
const SERVER_PACKAGE =
  /^(?:server-only|next\/headers|@libsql\/client|drizzle-orm\/(?:libsql|node-postgres|postgres-js|better-sqlite3|bun-sqlite|mysql2|neon-http|neon-serverless|vercel-postgres|planetscale-serverless|d1|pglite)|pg|postgres|mysql2|better-sqlite3|@prisma\/client|mongodb|mongoose|ioredis|redis|stripe|bcrypt|argon2|nodemailer|firebase-admin|@aws-sdk\/[\w-]+|@vercel\/(?:kv|postgres|blob)|@neondatabase\/serverless|@planetscale\/database)(?:\/.*)?$/;

/** What a module imports statically: `import … from`, bare imports, `export … from` and `require`; type-only ones left out. */
export function importsOf(code: string): string[] {
  const text = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:^|[;\n])\s*(?:import|export)\s+(?!type\b)(?:[^"'`;]*?\bfrom\s*)?["']([^"']+)["']|\brequire\(\s*["']([^"']+)["']\s*\)/g)) {
    out.add((m[1] ?? m[2])!);
  }
  return [...out];
}

/**
 * Whether a module only runs on a server: it imports a database driver or server SDK, next/headers, or server-only.
 * One that only takes a Node built-in (randomUUID, say) keeps its code; the built-in gets stand-ins by name.
 */
export function isServerCode(code: string): boolean {
  return importsOf(code).some((spec) => SERVER_PACKAGE.test(spec));
}

/** The names a module takes from `spec`: named imports, and the members a namespace import reads. */
function importedNames(code: string, spec: string): string[] {
  const q = spec.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const names = new Set<string>();
  for (const m of code.matchAll(new RegExp(`(?:import|export)\\s+(?!type\\b)([^;"'\`]*?)\\s*from\\s*["']${q}["']`, "g"))) {
    const clause = m[1]!;
    for (const part of clause.match(/\{([^}]*)\}/)?.[1]?.split(",") ?? []) {
      const p = part.trim();
      if (p && !p.startsWith("type ")) names.add(p.split(/\s+as\s+/)[0]!.trim());
    }
    const ns = clause.match(/\*\s*as\s+([\w$]+)/)?.[1];
    if (ns) for (const u of code.matchAll(new RegExp(`\\b${ns.replace(/\$/g, "\\$")}\\.([\\w$]+)`, "g"))) names.add(u[1]!);
  }
  return [...names].filter((n) => n !== "default" && /^[A-Za-z_$][\w$]*$/.test(n)).sort();
}

/**
 * A stand-in for whatever server code hands back: callable, awaitable to itself, any member another stand-in, empty
 * when listed or iterated, "" as text and 0 as a number. A page that loads data draws its frame and empty lists.
 */
const FAKE = `const __mycSeen = new Set();
const __mycList = { map: () => [], filter: () => [], flatMap: () => [], slice: () => [], concat: () => [], sort: () => [], toSorted: () => [], reverse: () => [], forEach: () => {}, some: () => false, every: () => false, includes: () => false, has: () => false, join: () => "", toString: () => "", toLocaleString: () => "", reduce: (_f, init) => init, find: () => __mycFake("found"), findLast: () => __mycFake("found"), at: () => __mycFake("item"), indexOf: () => -1, findIndex: () => -1, keys: () => [].values(), values: () => [].values(), entries: () => [].values() };
const __mycFake = (path) => new Proxy(function () {}, {
  get: (_, k) =>
    k === Symbol.toPrimitive ? (hint) => (hint === "number" ? 0 : "")
    : k === Symbol.iterator ? function* () {}
    : typeof k === "symbol" || k === "then" || k === "prototype" ? undefined
    : k === "length" || k === "size" ? 0
    : Object.hasOwn(__mycList, k) ? __mycList[k]
    : __mycFake(path + "." + k),
  apply: () => {
    if (!__mycSeen.has(path)) {
      __mycSeen.add(path);
      console.info("[myc] " + path + "() runs on a server; here it answers with a stand-in");
    }
    return __mycFake(path + "()");
  },
  construct: () => __mycFake("new " + path),
});`;

/** What node:crypto's random functions are in a browser: the same, from Web Crypto. */
const CRYPTO: Record<string, string> = {
  randomUUID: "() => globalThis.crypto.randomUUID()",
  randomInt: "(a, b) => (b === undefined ? Math.floor(Math.random() * a) : a + Math.floor(Math.random() * (b - a)))",
  randomBytes: `(n) => { const b = globalThis.crypto.getRandomValues(new Uint8Array(n)); b.toString = () => [...b].map((x) => x.toString(16).padStart(2, "0")).join(""); return b; }`,
  getRandomValues: "(a) => globalThis.crypto.getRandomValues(a)",
};

/** A module of stand-ins: its default and each name. */
function fakeModule(label: string, names: string[], passThrough: string[] = []): string {
  const real = /^(node:)?crypto$/.test(label) ? CRYPTO : {};
  return [
    FAKE,
    `export default __mycFake(${JSON.stringify(label)});`,
    ...names
      .filter((n) => n !== "default" && !n.startsWith("__myc"))
      .map((n) => `export const ${n} = ${real[n] ?? `__mycFake(${JSON.stringify(`${label}.${n}`)})`};`),
    ...passThrough,
  ].join("\n");
}

/** next/font's loaders, each giving a font with no class or variable, so text keeps the page's font. */
function fontModule(names: string[]): string {
  const font = "() => ({ className: \"\", variable: \"\", style: {} })";
  return [`export default ${font};`, ...names.map((n) => `export const ${n} = ${font};`)].join("\n");
}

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

/**
 * Stands in for what only runs inside a framework or on a server: next/* modules, server actions, server code (a
 * module that imports a database driver, server SDK or server-only is replaced by stand-ins for its exports) and the
 * Node built-ins project code takes, by name. `keep` are the files that stay as they are even when they're server
 * code: the component itself and the playground's own (.mycelium). `where` names a file from the project root.
 */
function stubs(dir: string, keep: (abs: string) => boolean, where: (abs: string) => string, overlay?: Overlay): BunPlugin {
  return {
    name: "myc-stubs",
    setup(build) {
      const read = (abs: string | undefined) => {
        if (!abs) return "";
        try {
          return overlay?.text(abs) ?? readFileSync(abs, "utf8");
        } catch {
          return "";
        }
      };
      build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
        if (/[\\/]node_modules[\\/]/.test(args.path)) return undefined;
        const old = overlay?.text(args.path);
        const code = old ?? (await Bun.file(args.path).text());
        // Server actions run on the server: the browser gets functions that only say so, and none of their imports.
        if (USE_SERVER.test(code)) {
          const action = (name: string) =>
            `async () => { console.warn(${JSON.stringify(`${name} is a server action; it doesn't run in the playground`)}); }`;
          const contents = exportNames(code)
            .map((n) => (n === "default" ? `export default ${action(n)};` : `export const ${n} = ${action(n)};`))
            .join("\n");
          return { contents, loader: "js" };
        }
        if (!keep(args.path) && isServerCode(code)) {
          const label = where(args.path).replace(/\.[cm]?[jt]sx?$/, "");
          const reexports = [...code.matchAll(/^\s*export\s*\*\s*from\s*["'][^"']+["'];?/gm)].map((m) => m[0].trim());
          return { contents: fakeModule(label, exportNames(code), reexports), loader: "js" };
        }
        return old === undefined ? undefined : { contents: old, loader: loaderOf(args.path) as "tsx" };
      });
      const names = Object.keys(STUBS).map((n) => n.replace(/[/-]/g, "\\$&"));
      build.onResolve({ filter: new RegExp(`^(${names.join("|")})$`) }, (args) => ({ path: stubFile(dir, args.path) }));
      // What project code takes from a Node built-in, and any next/font loader: stand-ins by name.
      build.onResolve({ filter: SERVER_BUILTIN }, (args) => {
        if (!args.importer || /[\\/]node_modules[\\/]/.test(args.importer)) return undefined;
        return { path: `${args.path}?${importedNames(read(args.importer), args.path).join(",")}`, namespace: "myc-fake" };
      });
      build.onResolve({ filter: /^next\/font\/(google|local)$/ }, (args) => {
        return { path: `next/font?${importedNames(read(args.importer), args.path).join(",")}`, namespace: "myc-fake" };
      });
      build.onLoad({ filter: /.*/, namespace: "myc-fake" }, (args) => {
        const [spec, list] = args.path.split("?") as [string, string | undefined];
        const names = list ? list.split(",") : [];
        return { contents: spec === "next/font" ? fontModule(names) : fakeModule(spec, names), loader: "js" };
      });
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
html body{overflow:auto}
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
// The examples' own height, not the body's: an app's stylesheet may pin html and body to the window's height. One
// drawn fixed to the window (a dialog over the app) has no height of its own, so it gets room enough to show.
const OVERLAY = 600;
const overlaid = () => [...document.querySelectorAll("#root .myc-example *")].some((el) => getComputedStyle(el).position === "fixed" && el.getBoundingClientRect().height > 0);
const height = () => {
  const shown = [...document.querySelectorAll("#root .myc-example")];
  if (shown.length === 0) return document.body.scrollHeight;
  const last = shown[shown.length - 1];
  const pad = parseFloat(getComputedStyle(document.body).paddingBottom) || 0;
  const own = last.getBoundingClientRect().top + window.scrollY + Math.max(last.scrollHeight, last.getBoundingClientRect().height) + pad;
  return overlaid() ? Math.max(own, OVERLAY) : own;
};
let queued = false;
const report = () => {
  if (queued) return;
  queued = true;
  // A timer, not an animation frame: a browser holds those back in frames scrolled out of view.
  setTimeout(() => {
    queued = false;
    parent.postMessage({ myc: { slug: ${JSON.stringify(slug)}, at: ${JSON.stringify(at ?? "")}, height: Math.ceil(height()), empty: !drawn() && !document.querySelector(".myc-error") } }, "*");
  }, 50);
};
new ResizeObserver(report).observe(document.body);
new MutationObserver(report).observe(document.body, { childList: true, subtree: true });
// One connection to /events for every frame on the page: a browser keeps only six open to a host, so a sheet of many
// frames each holding its own would leave the rest waiting forever. The frame holding the lock listens and tells the
// others; when it reloads, another takes over.
const changes = new BroadcastChannel("myc-events");
changes.onmessage = () => location.reload();
if (navigator.locks) {
  navigator.locks.request("myc-events", () => new Promise(() => {
    new EventSource("/events").onmessage = () => (changes.postMessage("change"), location.reload());
  }));
} else new EventSource("/events").onmessage = () => location.reload();`;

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
  // Each app's stylesheets go through its own pipeline: the nearest PostCSS config above the stylesheet, else its package's.
  const real = realpathSync(root);
  const inRoot = (abs: string) => (abs.startsWith(real + sep) && !abs.startsWith(root + sep) ? join(root, abs.slice(real.length)) : abs);
  const workers = new Map<string, Styles>();
  const stylesFor = (file: string): Styles => {
    const abs = inRoot(file);
    let at = packageOf(root, abs);
    for (let d = dirname(abs); d === root || d.startsWith(root + sep); d = dirname(d)) {
      if (POSTCSS.some((f) => existsSync(join(d, f)))) {
        at = d;
        break;
      }
      if (d === root) break;
    }
    let w = workers.get(at);
    if (!w) workers.set(at, (w = new Styles(at)));
    return w;
  };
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
    const file = store.get(slug)?.root.file;
    const cfg = renderConfig(root, file).render ?? {};
    const wrapper = cfg.wrapper?.split("#")[0];
    const examples = `.mycelium/examples/${slug}.tsx`;
    const own = (cfg.css ?? []).filter((f) => !/(^|\/)node_modules\//.test(f));
    return [...own, ...(cfg.setup ?? []), ...(wrapper ? [wrapper] : []), ...(existsSync(join(root, examples)) ? [examples] : [])];
  }

  /** The files a build leaves as they are, server imports or not: the component's own, and the playground's (.mycelium). */
  const keeps = (file: string) => {
    const own = resolve(root, file);
    const mine = join(root, ".mycelium") + sep;
    return (abs: string) => {
      const path = inRoot(abs);
      return path === own || path.startsWith(mine);
    };
  };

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
    const source = entrySource(root, { ...r.entry, root: r.root }, { ...c, callbacks }, renderConfig(root, r.root.file), up);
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
        plugins: [...(overlay ? [overlaid(overlay)] : []), stubs(dir, keeps(r.root.file), (abs) => posix(relative(root, inRoot(abs))), overlay), aliases(paths), stylesheets(stylesFor, overlay)],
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
    // The app's own page around it: the classes and data attributes on its <html> and <body> (a dark theme, say),
    // and the scripts its index.html runs first, so the component draws on the app's background.
    const file = store.get(slug)?.root.file;
    const frame = file ? frameOf(root, packageOf(root, file)) : { html: {}, body: {}, scripts: [] };
    const attrs = (a: Record<string, string>) => Object.entries(a).map(([k, v]) => ` ${k}="${esc(v)}"`).join("");
    const scripts = frame.scripts.map((code) => `<script>${code}</script>`).join("");
    return html(`<!doctype html><html${attrs(frame.html)}><head><meta charset="utf-8"><title>${esc(slug)}</title>
<style>${PAGE_CSS}</style><script>${shim}</script>${scripts}${head}</head><body${attrs(frame.body)}>${body}<script>${RESIZE(slug, at)}</script></body></html>`);
  }

  /** The sheet as data, for the page and for a harness drawing its own. */
  function sheet() {
    return sheetOf(root, lib(), snapshots, { name: projectName(root), css: allGlobalCss(root, store.all().map((e) => e.root.file)) });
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
      for (const w of workers.values()) w.stop();
      server.stop(true);
    },
  };
}

function html(body: string): Response {
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
}
