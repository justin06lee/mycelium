import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../src/cli.ts";
import { type Playground, play } from "../src/play.ts";
import type { Sheet } from "../src/sheet.ts";

let dir: string;
let p: Playground | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "myc-sheet-"));
  cpSync(join(import.meta.dir, "fixtures", "app"), dir, { recursive: true });
  symlinkSync(join(import.meta.dir, "..", "node_modules"), join(dir, "node_modules"));
});

afterEach(() => {
  p?.stop();
  p = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function myc(...args: string[]): { code: number; out: string } {
  const out: string[] = [];
  const code = run(["-C", dir, ...args], { out: (t) => out.push(t), err: (t) => out.push(t) });
  return { code, out: out.join("\n") };
}

const read = (file: string) => readFileSync(join(dir, file), "utf8");
function write(file: string, text: string) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
}
const card = "src/components/Card.tsx";

async function get(path: string) {
  const r = await fetch(new URL(path, p!.url));
  return { status: r.status, text: await r.text() };
}
async function post(path: string, body: unknown) {
  const r = await fetch(new URL(path, p!.url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
}
const sheet = async () => JSON.parse((await get("/api/sheet")).text) as Sheet;
const item = async (slug: string) => (await sheet()).items.find((i) => i.slug === slug)!;
/** The bundle a page loads, for its own render or an approved one. */
async function bundle(path: string) {
  const page = (await get(path)).text;
  const src = page.match(/src="(\/out\/[^"]+\.js)"/)?.[1];
  expect(src).toBeDefined();
  return (await get(src!)).text;
}

test("components take a level; add --all puts screens on pages", () => {
  expect(myc("add", "card", card, "--level", "atom").code).toBe(0);
  expect(JSON.parse(myc("show", "card", "--json", "--no-code").out).level).toBe("atom");
  expect(myc("edit", "card", "--level", "molecule").code).toBe(0);
  expect(JSON.parse(myc("show", "card", "--json", "--no-code").out).level).toBe("molecule");
  expect(myc("edit", "card", "--level", "none").code).toBe(0);
  expect(JSON.parse(myc("show", "card", "--json", "--no-code").out).level).toBeUndefined();
  expect(myc("edit", "card", "--level", "widget").code).toBe(2);
  myc("add", "--all");
  expect(JSON.parse(myc("show", "home-page", "--json", "--no-code").out).level).toBe("page");
});

test("myc sheet lists components by level and what isn't on the sheet yet", () => {
  myc("add", "card", card, "--level", "atom");
  const s = JSON.parse(myc("sheet", "--json").out) as Sheet;
  expect(s.items).toEqual([expect.objectContaining({ slug: "card", level: "atom", render: "/c/card", verdict: null })]);
  expect(s.inbox.map((c) => c.suggested)).toContain("toggle-switch");
  const text = myc("sheet").out;
  expect(text).toContain("Atoms\n  card — Card");
  expect(text).toContain("Not on the sheet");
});

test("an approval keeps a snapshot; a change shows both versions, and keep old puts the component's own files back", async () => {
  myc("add", "card", card, "--level", "atom", "--example", 'basic={"title":"Hello"}');
  p = play(dir, { port: 0 });
  expect((await get("/")).text).toContain("/api/sheet");

  // Approving from the sheet writes gusteau's review file and keeps the component as it is.
  const approved = await post("/api/design/review", { id: "card", verdict: "approve", text: "nice" });
  expect(approved.status).toBe(200);
  const review = JSON.parse(read("design/review.json"));
  expect(review.items.card).toMatchObject({ verdict: "approve", thread: [{ author: "you", text: "nice" }] });
  const snapshot = review.items.card.approved.snapshot as string;
  const snap = JSON.parse(read(`.mycelium/snapshots/${snapshot}.json`));
  expect(Object.keys(snap.files)).toEqual(expect.arrayContaining([card, "src/lib/cn.ts"]));
  expect(snap.own).toEqual([card]);
  expect(read(".mycelium/snapshots/.gitignore")).toBe("*\n");
  expect((await item("card")).changed).toBeUndefined();

  // A comment or a reformat isn't a change.
  write(card, read(card).replace("export function Card", "// the card\nexport   function Card"));
  expect((await item("card")).changed).toBeUndefined();

  // A real one is, and both versions render: the approved one from the snapshot, the new one from disk.
  write(card, read(card).replace("<h2>{title}</h2>", "<h2>{title}!</h2>"));
  write("src/lib/cn.ts", `${read("src/lib/cn.ts")}\nexport const extra = 1;\n`);
  const changed = (await item("card")).changed!;
  expect(changed).toEqual({ own: [card], other: ["src/lib/cn.ts"], before: `/c/card?at=${snapshot}` });
  expect(await bundle(changed.before!)).not.toContain('"!"');
  expect(await bundle("/c/card")).toContain('"!"');

  // Keep old: Card.tsx goes back; cn.ts is shared with ToggleSwitch, so it stays and is said.
  const kept = await post("/api/design/keep", { id: "card", keep: "old" });
  expect(kept.json).toMatchObject({ restored: [card], skipped: ["src/lib/cn.ts"] });
  expect(read(card)).not.toContain("{title}!");
  expect(read("src/lib/cn.ts")).toContain("extra");
  const thread = JSON.parse(read("design/review.json")).items.card.thread;
  expect(thread.at(-1).text).toBe(`Kept the approved version: put back ${card}. Not put back, since other code shares them: src/lib/cn.ts.`);
  expect((await item("card")).changed).toEqual({ own: [], other: ["src/lib/cn.ts"], before: `/c/card?at=${snapshot}` });

  // Keep new: what it is now becomes the approved version.
  await post("/api/design/keep", { id: "card", keep: "new" });
  const now = await item("card");
  expect(now.changed).toBeUndefined();
  expect(now.approved!.snapshot).not.toBe(snapshot);
  expect(now.thread.at(-1)!.text).toBe("Kept the new version.");
});

test("an approved version renders even when it imported a file that's gone now", async () => {
  write("src/components/Badge.tsx", 'export function Badge() {\n  return <b>old badge</b>;\n}\n');
  write(card, read(card).replace('import { cn } from "@/lib/cn";', 'import { cn } from "@/lib/cn";\nimport { Badge } from "./Badge";').replace("{children as never}", "<Badge />\n      {children as never}"));
  myc("add", "card", card);
  p = play(dir, { port: 0 });
  await post("/api/design/review", { id: "card", verdict: "approve" });
  const at = (await item("card")).approved!.snapshot;

  write(card, read(card).replace('import { Badge } from "./Badge";\n', "").replace("<Badge />\n      ", ""));
  unlinkSync(join(dir, "src/components/Badge.tsx"));
  expect(await bundle(`/c/card?at=${at}`)).toContain("old badge");
  expect(await bundle("/c/card")).not.toContain("old badge");
});

test("the review file is where gusteau's project.yaml says, and myc restore keeps the old version from the shell", async () => {
  write(".gusteau/project.yaml", "kind: product\nreview: web/design/review.json\n");
  myc("add", "card", card);
  p = play(dir, { port: 0 });
  await post("/api/design/review", { id: "card", verdict: "approve" });
  expect(existsSync(join(dir, "web/design/review.json"))).toBe(true);
  expect(existsSync(join(dir, "design/review.json"))).toBe(false);

  write(card, read(card).replace("<h2>", '<h2 className="big">'));
  const r = myc("restore", "card", "--json");
  expect(JSON.parse(r.out)).toMatchObject({ restored: [card], skipped: [] });
  expect(read(card)).not.toContain("big");
  expect(myc("restore", "card", "--to", "abc123").code).toBe(1);
});

test("notes on tokens and verdicts taken back", async () => {
  write("src/app/globals.css", ":root { --color-ink: #222; --space-2: 8px; --radius-md: 8px; --tone: var(--color-ink); }\n");
  write("src/app/layout.tsx", 'import "./globals.css";\nexport default function RootLayout({ children }: { children: unknown }) {\n  return <html><body>{children as never}</body></html>;\n}\n');
  myc("add", "card", card);
  p = play(dir, { port: 0 });
  const s = await sheet();
  expect(s.tokens.map((t) => t.id)).toEqual(["tokens-color", "tokens-space", "tokens-shape"]);
  expect(s.tokens[0]!.tokens).toContainEqual({ name: "--tone", value: "#222" });

  await post("/api/design/review", { id: "tokens-color", verdict: "change", text: "warmer" });
  expect((await sheet()).tokens[0]).toMatchObject({ verdict: "change", thread: [{ text: "warmer" }] });
  await post("/api/design/review", { id: "card", verdict: "discuss" });
  await post("/api/design/review", { id: "card", verdict: null });
  expect((await item("card")).verdict).toBeNull();
  expect((await post("/api/design/keep", { id: "card", keep: "old" })).status).toBe(409);
});
