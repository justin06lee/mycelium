import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../src/cli.ts";
import { bridges, entrySource, frameOf, globalCss, importsOf, isServerCode, type Playground, play, referencedAliases, renderConfig } from "../src/play.ts";
import type { Entry } from "../src/types.ts";

let dir: string;
let p: Playground | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "myc-play-"));
  cpSync(join(import.meta.dir, "fixtures", "app"), dir, { recursive: true });
  // The fixture has no dependencies of its own; React comes from this repo's.
  symlinkSync(join(import.meta.dir, "..", "node_modules"), join(dir, "node_modules"));
});

afterEach(() => {
  p?.stop();
  p = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function myc(...args: string[]): number {
  return run(["-C", dir, ...args], { out: () => {}, err: (t) => console.error(t) });
}

function write(file: string, text: string) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
}

const get = async (path: string) => {
  const r = await fetch(new URL(path, p!.url));
  return { status: r.status, text: await r.text() };
};

test("a component renders from its own code with its examples", async () => {
  expect(myc("add", "card", "src/components/Card.tsx", "--example", 'basic={"title":"Hello from an example"}')).toBe(0);
  p = play(dir, { port: 0 });

  const page = await get("/c/card");
  expect(page.text).toContain('<div id="root"></div>');
  expect(page.text).toContain('src="/out/card/card.js"');

  const js = await get("/out/card/card.js");
  expect(js.status).toBe(200);
  expect(js.text).toContain("Hello from an example");
  expect(js.text).toContain("createRoot");

  const entry = readFileSync(join(dir, ".mycelium/play/card.tsx"), "utf8");
  expect(entry).toContain('import { Card as Component } from "../../src/components/Card.tsx"');
  expect(readFileSync(join(dir, ".mycelium/play/.gitignore"), "utf8")).toBe("*\n");

  const api = JSON.parse((await get("/api/components")).text);
  expect(api).toEqual([expect.objectContaining({ slug: "card", examples: ["basic"], url: `${p.url}c/card` })]);
  const index = (await get("/")).text;
  // The index is the design sheet, drawn from /api/sheet in the playground's own tokens; each render reports
  // whether it drew anything.
  expect(index).toContain("/api/sheet");
  expect(index).toContain("--color-surface:");
  expect(page.text).toContain("empty: !drawn()");
});

test("CSS modules and path aliases bundle, and the stylesheet is linked", async () => {
  myc("add", "settings-dialog", "src/settings/SettingsDialog.tsx#SettingsDialog");
  p = play(dir, { port: 0 });
  const page = await get("/c/settings-dialog");
  const css = page.text.match(/href="(\/out\/settings-dialog\/[^"]+\.css)"/)?.[1];
  expect(css).toBeDefined();
  expect((await get(css!)).text).toContain("dialog");
});

test("framework modules are stubbed and example files can pass JSX", async () => {
  write(
    "src/components/NavLink.tsx",
    `import Link from "next/link";
import { usePathname } from "next/navigation";
export function NavLink({ href, label }: { href: string; label: string }) {
  return <Link href={href} data-active={usePathname() === href}>{label}</Link>;
}`,
  );
  myc("add", "nav-link", "src/components/NavLink.tsx");
  write(
    ".mycelium/examples/nav-link.tsx",
    `import { NavLink } from "@/components/NavLink";
export const Home = () => <nav><NavLink href="/" label="Example file home" /></nav>;`,
  );
  p = play(dir, { port: 0 });
  expect((await get("/c/nav-link")).text).not.toContain("myc-error\">");
  const js = (await get("/out/nav-link/nav-link.js")).text;
  expect(js).toContain("Example file home");
  expect(js).not.toContain("next/dist");
});

test("what can't render says why instead of failing", async () => {
  myc("add", "settings-row", "src/settings/SettingsDialog.tsx#Row");
  write("src/components/Broken.tsx", `import { missing } from "./nowhere";\nexport function Broken() { return <p>{missing}</p>; }`);
  myc("add", "broken", "src/components/Broken.tsx");
  p = play(dir, { port: 0 });
  expect((await get("/c/settings-row")).text).toContain("isn't exported");
  expect((await get("/c/broken")).text).toContain("nowhere");
  expect((await get("/c/nope")).text).toContain("no component named nope");
});

test("stylesheets go through the project's own PostCSS config, and global CSS comes from the app's entry", async () => {
  write("postcss.config.mjs", `export default { plugins: { "./brand.mjs": { color: "rebeccapurple" } } };`);
  write(
    "brand.mjs",
    `const brand = (opts) => ({ postcssPlugin: "brand", Declaration(d) { if (d.value === "BRAND") d.value = opts.color; } });
brand.postcss = true;
export default brand;`,
  );
  write("src/app/globals.css", `body { color: BRAND; }`);
  write("src/app/layout.tsx", `import "./globals.css";\nexport default function RootLayout({ children }: { children: unknown }) { return children; }`);
  expect(globalCss(dir)).toEqual(["src/app/globals.css"]);

  myc("add", "card", "src/components/Card.tsx");
  p = play(dir, { port: 0 });
  const page = await get("/c/card");
  const css = page.text.match(/href="(\/out\/card\/[^"]+\.css)"/)?.[1];
  expect((await get(css!)).text).toContain("color: #639");
});

test("async server components are awaited and server actions stay on the server", async () => {
  write(
    "src/app/actions.ts",
    `"use server";
import { readFileSync } from "node:fs";
export async function save(form: FormData) { return readFileSync(String(form.get("path")), "utf8"); }`,
  );
  write(
    "src/app/notes/page.tsx",
    `import { save } from "../actions";
export default async function Notes({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const { q } = await searchParams;
  return <form action={save}><p>Notes for {q}</p></form>;
}`,
  );
  myc("add", "notes-page", "src/app/notes/page.tsx", "--example", 'search={"searchParams":{"q":"bugs"}}');
  p = play(dir, { port: 0 });
  expect((await get("/c/notes-page")).text).not.toContain('myc-error">');
  const js = (await get("/out/notes-page/notes-page.js")).text;
  expect(js).toContain("save is a server action");
  expect(js).not.toContain("readFileSync");
  expect(readFileSync(join(dir, ".mycelium/play/notes-page.tsx"), "utf8")).toContain("const screen = true;");
});

test("callback props get logging stand-ins, a setup module runs first, and preload bridges are shimmed", async () => {
  write(
    "src/components/Dialog.tsx",
    `export function Dialog({ title, onClose, onSave }: { title: string; onClose: () => void; onSave?: (v: string) => void }) {
  return <div><h3>{title}</h3><button onClick={onClose}>close</button><button onClick={() => onSave?.("x")}>save</button></div>;
}`,
  );
  write(".mycelium/setup.ts", `(window as any).desk = { load: async () => ({ ok: true }) };`);
  write("src/preload/index.ts", `import { contextBridge } from "electron";\ncontextBridge.exposeInMainWorld("desk", {});`);
  expect(bridges(dir)).toContain("desk");
  myc("add", "dialog", "src/components/Dialog.tsx", "--example", 'basic={"title":"Hi"}');
  p = play(dir, { port: 0 });
  const page = (await get("/c/dialog")).text;
  expect(page).toContain('"desk"]');
  const entry = readFileSync(join(dir, ".mycelium/play/dialog.tsx"), "utf8");
  expect(entry).toContain('["onClose","onSave"]');
  expect(entry.indexOf('import "../../.mycelium/setup.ts";')).toBeLessThan(entry.indexOf("import * as React"));
});

test("path aliases come from tsconfigs the root one references", async () => {
  write("tsconfig.json", `{ "files": [], "references": [{ "path": "./tsconfig.web.json" }] }`);
  write(
    "tsconfig.web.json",
    `{ // comments are allowed here
  "compilerOptions": { "jsx": "react-jsx", "baseUrl": ".", "paths": { "~ui/*": ["src/components/*"], "@/*": ["src/*"] } },
}`,
  );
  write("src/components/Shelf.tsx", `import { Card } from "~ui/Card";\nexport function Shelf() { return <Card title="On the shelf" />; }`);
  expect(referencedAliases(dir).map((a) => a.pattern.source)).toEqual(["^~ui\\/(.*)$", "^@\\/(.*)$"]);
  myc("add", "shelf", "src/components/Shelf.tsx");
  p = play(dir, { port: 0 });
  expect((await get("/c/shelf")).text).not.toContain('myc-error">');
  expect((await get("/out/shelf/shelf.js")).text).toContain("On the shelf");
});

test("the entry wraps renders in the configured provider and loads global CSS", () => {
  const entry: Entry = {
    slug: "card",
    name: "Card",
    aliases: [],
    note: "",
    tags: [],
    root: { file: "src/components/Card.tsx", symbol: "Card" },
    pins: [],
    examples: [{ name: "basic", props: { title: "Hi" } }],
    createdAt: "",
    updatedAt: "",
  };
  const source = entrySource(dir, entry, { symbol: "Card", default: false, kind: "component" }, {
    render: { wrapper: "src/Providers.tsx#Providers", css: ["src/app/globals.css"] },
  });
  expect(source).toContain('import { Providers as Wrapper } from "../../src/Providers.tsx";');
  expect(source).toContain('import "../../src/app/globals.css";');
  expect(source).toContain('[{"name":"basic","props":{"title":"Hi"}}]');
  expect(entrySource(dir, entry, { symbol: "Card", default: true, kind: "component" }, {})).toContain(
    'import Component from "../../src/components/Card.tsx";',
  );
});

test("examples are set, replaced and removed through edit", () => {
  myc("add", "card", "src/components/Card.tsx", "--example", 'a={"title":"A"}');
  myc("edit", "card", "--example", 'a={"title":"A2"}', "--example", "b");
  const stored = () => JSON.parse(readFileSync(join(dir, ".mycelium/components/card.json"), "utf8")) as Entry;
  expect(stored().examples).toEqual([
    { name: "a", props: { title: "A2" } },
    { name: "b", props: {} },
  ]);
  myc("edit", "card", "--unexample", "a");
  expect(stored().examples).toEqual([{ name: "b", props: {} }]);
  expect(run(["-C", dir, "edit", "card", "--example", "c={not json"], { out: () => {}, err: () => {} })).toBe(2);
  expect(existsSync(join(dir, ".mycelium/play"))).toBe(false);
});

test("in a monorepo, a component renders with the React of the package that owns it", async () => {
  // React only in apps/web, none at the root: the entry, and the next/link stand-in, must resolve it from there.
  const mono = mkdtempSync(join(tmpdir(), "myc-mono-"));
  try {
    writeFileSync(join(mono, "package.json"), JSON.stringify({ name: "mono", private: true, workspaces: ["apps/*"] }));
    mkdirSync(join(mono, "apps/web/src"), { recursive: true });
    mkdirSync(join(mono, "apps/web/node_modules"));
    for (const pkg of ["react", "react-dom", "scheduler"]) symlinkSync(join(import.meta.dir, "../node_modules", pkg), join(mono, "apps/web/node_modules", pkg));
    writeFileSync(join(mono, "apps/web/src/Badge.tsx"), 'import Link from "next/link";\n\nexport function Badge() {\n  return <Link href="/x">monorepo badge</Link>;\n}\n');
    expect(run(["-C", mono, "add", "badge", "apps/web/src/Badge.tsx"], { out: () => {}, err: (t) => console.error(t) })).toBe(0);
    p = play(mono, { port: 0 });
    const page = (await get("/c/badge")).text;
    expect(page.match(/myc-error">([^<]*)/)?.[1]).toBeUndefined();
    const js = (await get(page.match(/src="(\/out\/[^"]+\.js)"/)![1]!)).text;
    expect(js).toContain("monorepo badge");
    expect(existsSync(join(mono, "apps/web/node_modules/.cache/myc-play/badge.tsx"))).toBe(true);
    expect(existsSync(join(mono, ".mycelium/play"))).toBe(false);
  } finally {
    p?.stop();
    p = undefined;
    rmSync(mono, { recursive: true, force: true });
  }
}, 60_000);

/** A monorepo with two apps that share no styles, React only in each app's own node_modules. */
function monorepo(): string {
  const mono = mkdtempSync(join(tmpdir(), "myc-mono-"));
  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(mono, file)), { recursive: true });
    writeFileSync(join(mono, file), text);
  };
  put("package.json", JSON.stringify({ name: "mono", private: true }));
  for (const app of ["apps/web", "apps/desk"]) {
    put(`${app}/package.json`, JSON.stringify({ name: app.split("/")[1] }));
    mkdirSync(join(mono, app, "node_modules"), { recursive: true });
    for (const pkg of ["react", "react-dom", "scheduler"]) symlinkSync(join(import.meta.dir, "../node_modules", pkg), join(mono, app, "node_modules", pkg));
  }
  // The site: a Next layout with its theme on <html> and <body>, and its global CSS.
  put("apps/web/src/app/globals.css", ".web-only { color: ember; }");
  put(
    "apps/web/src/app/layout.tsx",
    `import "./globals.css";
export default function RootLayout({ children }: { children: unknown }) {
  return (<html lang="en" className="dark" data-mode={"night"} style={{ colorScheme: "dark" }}><body className="bg-ink text-ash">{children as never}</body></html>);
}`,
  );
  put("apps/web/src/Badge.tsx", `export function Badge({ label }: { label: string }) {\n  return <b className="web-only">{label}</b>;\n}\n`);
  // The desktop app: index.html sets the theme before the first paint and loads src/main.tsx, which imports its CSS.
  put(
    "apps/desk/index.html",
    `<!doctype html><html lang="en"><head><script>document.documentElement.dataset.theme = "dark";</script><script type="application/ld+json">{}</script></head>
<body class="desk"><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
  );
  put("apps/desk/src/styles.css", ".desk-only { color: slate; }");
  put("apps/desk/src/main.tsx", `import "./styles.css";\n`);
  put("apps/desk/src/Row.tsx", `export function Row() {\n  return <p className="desk-only">desk row</p>;\n}\n`);
  return mono;
}

test("in a monorepo, each component gets its own app's stylesheet and page", () => {
  const mono = monorepo();
  try {
    expect(globalCss(mono, join(mono, "apps/web"))).toEqual(["apps/web/src/app/globals.css"]);
    expect(renderConfig(mono, "apps/desk/src/Row.tsx").render?.css).toEqual(["apps/desk/src/styles.css"]);
    expect(renderConfig(mono, "apps/web/src/Badge.tsx").render?.css).toEqual(["apps/web/src/app/globals.css"]);
    // Literal attributes only: the style object and lang are left out.
    expect(frameOf(mono, join(mono, "apps/web"))).toEqual({ html: { class: "dark", "data-mode": "night" }, body: { class: "bg-ink text-ash" }, scripts: [] });
    expect(frameOf(mono, join(mono, "apps/desk"))).toEqual({ html: {}, body: { class: "desk" }, scripts: ['document.documentElement.dataset.theme = "dark";'] });

    // config.json's packages scope render settings by folder, the longest one holding the component winning.
    mkdirSync(join(mono, ".mycelium"), { recursive: true });
    writeFileSync(
      join(mono, ".mycelium/config.json"),
      JSON.stringify({
        render: { setup: [".mycelium/setup.ts"] },
        packages: { apps: { render: { css: ["apps/shared.css"] } }, "apps/desk/": { render: { css: ["apps/desk/src/theme.css"], wrapper: "apps/desk/src/Shell.tsx#Shell" } } },
      }),
    );
    expect(renderConfig(mono, "apps/desk/src/Row.tsx").render).toEqual({
      setup: [".mycelium/setup.ts"],
      css: ["apps/desk/src/theme.css"],
      wrapper: "apps/desk/src/Shell.tsx#Shell",
    });
    expect(renderConfig(mono, "apps/web/src/Badge.tsx").render?.css).toEqual(["apps/shared.css"]);
  } finally {
    rmSync(mono, { recursive: true, force: true });
  }
});

test("a monorepo component's page loads its app's CSS and starts as its app's page does", async () => {
  const mono = monorepo();
  try {
    const add = (...args: string[]) => run(["-C", mono, "add", ...args], { out: () => {}, err: (t) => console.error(t) });
    expect(add("badge", "apps/web/src/Badge.tsx", "--example", 'a={"label":"hi"}')).toBe(0);
    expect(add("row", "apps/desk/src/Row.tsx")).toBe(0);
    p = play(mono, { port: 0 });
    const cssOf = async (page: string) => (await Promise.all([...page.matchAll(/href="(\/out\/[^"]+\.css)"/g)].map(async (m) => (await get(m[1]!)).text))).join("\n");

    const web = (await get("/c/badge")).text;
    expect(web).toContain('<html class="dark" data-mode="night">');
    expect(web).toContain('<body class="bg-ink text-ash">');
    expect(await cssOf(web)).toContain("web-only");
    expect(await cssOf(web)).not.toContain("desk-only");

    const desk = (await get("/c/row")).text;
    expect(desk).toContain('<script>document.documentElement.dataset.theme = "dark";</script>');
    expect(desk).not.toContain("ld+json");
    expect(desk).toContain('<body class="desk">');
    expect(await cssOf(desk)).toContain("desk-only");
    expect(await cssOf(desk)).not.toContain("web-only");

    // The sheet names what a component needs when nothing gives it: Badge has an example, Row takes nothing.
    const sheet = JSON.parse((await get("/api/sheet")).text);
    expect(sheet.items.map((i: { slug: string; needs?: string[] }) => [i.slug, i.needs])).toEqual([
      ["badge", undefined],
      ["row", undefined],
    ]);
  } finally {
    p?.stop();
    p = undefined;
    rmSync(mono, { recursive: true, force: true });
  }
}, 60_000);

test("server code gets stand-ins: whole modules for server packages, Node built-ins by name", async () => {
  expect(isServerCode(`import { createClient } from "@libsql/client";`)).toBe(true);
  expect(isServerCode(`import "server-only";\nexport const x = 1;`)).toBe(true);
  expect(isServerCode(`import { randomUUID } from "node:crypto";`)).toBe(false);
  expect(isServerCode(`import type { Client } from "@libsql/client";`)).toBe(false);
  expect(importsOf(`// import "pg";\nconst url = "https://x"; import a from "./a";\nconst b = require("b");`)).toEqual(["./a", "b"]);

  write("src/db/index.ts", `import { createClient } from "@libsql/client";\nexport const db = createClient({ url: process.env.DATABASE_URL! });\n`);
  write(
    "src/lib/auth.ts",
    `import "server-only";
import { randomInt, scrypt, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { db } from "../db";
export async function currentViewer() { await cookies(); return db.query(String(randomInt(9)), scrypt, timingSafeEqual); }
export class Session {}`,
  );
  write("src/lib/ids.ts", `import { randomUUID } from "node:crypto";\nexport const newId = () => "id-" + randomUUID();\n`);
  write(
    "src/app/admin/page.tsx",
    `import { readFileSync } from "node:fs";
import { currentViewer } from "../../lib/auth";
import { newId } from "../../lib/ids";
export default async function Admin() {
  const viewer = await currentViewer();
  const rows = await viewer.rows;
  return <main data-id={newId()}><h1>Admin page heading</h1>{rows.map((r: { id: string }) => <p key={r.id}>{r.id}</p>)}{String(readFileSync)}</main>;
}`,
  );
  myc("add", "admin-page", "src/app/admin/page.tsx");
  p = play(dir, { port: 0 });
  const page = (await get("/c/admin-page")).text;
  expect(page.match(/myc-error">([^<]*)/)?.[1]).toBeUndefined();
  const js = (await get("/out/admin-page/admin-page.js")).text;
  expect(js).toContain("Admin page heading");
  // auth and the db are stood in for as whole modules; ids keeps its code, with Web Crypto's randomUUID.
  // (each stood-in module defines the helper, so the bundle numbers them: __mycFake2…)
  expect(js).toMatch(/__mycFake\d*\("src\/lib\/auth\.currentViewer"\)/);
  expect(js).toMatch(/__mycFake\d*\("src\/lib\/auth\.Session"\)/);
  expect(js).not.toContain("createClient");
  expect(js).toContain('"id-" + randomUUID()');
  expect(js).toContain("globalThis.crypto.randomUUID()");
});

test("the sheet names the props a component needs when nothing gives them", async () => {
  myc("add", "card", "src/components/Card.tsx");
  p = play(dir, { port: 0 });
  const needs = async () => JSON.parse((await get("/api/sheet")).text).items[0].needs;
  // title is required; children is optional.
  expect(await needs()).toEqual(["title"]);
  write(".mycelium/examples/card.tsx", `import { Card } from "@/components/Card";\nexport const Basic = () => <Card title="Hi" />;`);
  expect(await needs()).toBeUndefined();
});
