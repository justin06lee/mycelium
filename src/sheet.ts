import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Library, Resolved, Status } from "./engine.ts";
import { loadReview, type Note, type Verdict } from "./review.ts";
import type { Snapshots } from "./snapshots.ts";
import { suggest } from "./suggest.ts";
import { type CandidateKind, LEVELS, type Level } from "./types.ts";

/**
 * The design sheet as data: every registered component by level, smallest first, each with its verdict, its thread
 * and, when it changed since the user approved it, both versions to compare. The standalone sheet (`myc play`'s
 * page) draws it, and a harness can draw its own from `myc sheet --json` or the playground's /api/sheet.
 */
export interface SheetItem {
  slug: string;
  name: string;
  note: string;
  level: Level | null;
  kind?: CandidateKind;
  status: Status;
  /** Where the playground renders it (`/c/<slug>`), when a browser can. */
  render?: string;
  /** Why it doesn't render in a browser, when it doesn't. */
  why?: string;
  examples: string[];
  /** The props it takes that nothing gives it: required ones, not functions, when it has no examples to pass them. */
  needs?: string[];
  verdict: Verdict | null;
  thread: Note[];
  approved?: { snapshot: string; at: string };
  /** What changed since the approved version: its own files and what it shares or draws on, and where the approved one renders. */
  changed?: { own: string[]; other: string[]; before?: string };
}

export interface Token {
  name: string;
  value: string;
}

/** One group of the project's design tokens, read from the custom properties its global stylesheets set. */
export interface TokenItem {
  id: string;
  title: string;
  tokens: Token[];
  verdict: Verdict | null;
  thread: Note[];
}

export interface Sheet {
  name: string;
  levels: { level: Level; title: string }[];
  tokens: TokenItem[];
  items: SheetItem[];
  /** Components in the code that aren't on the sheet yet. */
  inbox: { file: string; symbol: string; kind: CandidateKind; suggested: string }[];
}

export const LEVEL_TITLES: Record<Level, string> = {
  atom: "Atoms",
  molecule: "Molecules",
  organism: "Organisms",
  template: "Templates",
  page: "Pages",
};

/** What the playground hands a page itself. */
const SCREEN_PROPS = new Set(["params", "searchParams"]);

/** Whether a component has examples to render with: prop sets on its entry, or an example file. */
function hasExamples(root: string, e: { slug: string; examples?: unknown[] }): boolean {
  return (e.examples?.length ?? 0) > 0 || existsSync(join(root, ".mycelium", "examples", `${e.slug}.tsx`));
}

/** Why a resolved component can't be drawn in a browser, or undefined when it can. */
export function unrenderable(lib: Library, r: Resolved): string | undefined {
  const slug = r.entry.slug;
  if (r.status === "orphaned") return `${slug}'s root ${r.root.file}#${r.root.symbol} is gone; myc check says where it went`;
  const c = lib.allCandidates().find((c) => c.file === r.root.file && c.symbol === r.root.symbol);
  if (!c) return `${r.root.file}#${r.root.symbol} isn't a component, so there's nothing to render`;
  if (!c.exported) return `${r.root.file}#${r.root.symbol} isn't exported, so the playground can't import it`;
  if (c.file.endsWith(".go")) return `${slug} is a terminal view written in Go, which a browser can't render; myc show ${slug} prints its code`;
  if (c.file.endsWith(".swift")) {
    return `${slug} is a SwiftUI view: it renders in Xcode's previews, not a browser. Its #Preview blocks are part of myc show ${slug}`;
  }
  return undefined;
}

// ── tokens ───────────────────────────────────────────────────────────

const GROUPS: { id: string; title: string; test: (name: string, value: string) => boolean }[] = [
  { id: "tokens-color", title: "Color", test: (n, v) => /color|^--(bg|fg|ink|tone|surface|muted|accent|text|border)\b/.test(n) || /^(#|rgb|hsl|oklch|oklab|lab|lch|color\()/i.test(v) },
  { id: "tokens-space", title: "Space", test: (n) => /space|spacing|gap|^--s-\d/.test(n) },
  { id: "tokens-type", title: "Type", test: (n) => /type|font-size|text-(xs|sm|base|md|lg|xl|\d)|^--t-\d/.test(n) },
  { id: "tokens-shape", title: "Shape", test: (n) => /radius|^--r-\d|rounded/.test(n) },
  { id: "tokens-motion", title: "Motion and the rest", test: () => true },
];

/** Custom properties the stylesheets set, last one winning, with references to others resolved. */
export function readTokens(root: string, css: string[]): Token[] {
  const set = new Map<string, string>();
  const read = (file: string, seen: Set<string>) => {
    const path = join(root, file);
    if (seen.has(path) || !existsSync(path)) return;
    seen.add(path);
    const text = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of text.matchAll(/@import\s+(?:url\()?\s*["'](\.[^"']+)["']/g)) read(join(file, "..", m[1]!), seen);
    for (const m of text.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+?)\s*(?=;|})/g)) set.set(m[1]!, m[2]!.trim());
  };
  const seen = new Set<string>();
  for (const f of css) read(f, seen);
  const resolve = (v: string, depth = 0): string =>
    depth > 8 ? v : v.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)/g, (all, name: string, fallback?: string) => {
      const hit = set.get(name);
      return hit !== undefined ? resolve(hit, depth + 1) : (fallback?.trim() ?? all);
    });
  return [...set].map(([name, value]) => ({ name, value: resolve(value) }));
}

/** The tokens in their groups, each group one item on the sheet. */
export function tokenItems(root: string, css: string[]): Omit<TokenItem, "verdict" | "thread">[] {
  const left = readTokens(root, css);
  const out: Omit<TokenItem, "verdict" | "thread">[] = [];
  for (const g of GROUPS) {
    const mine = left.filter((t) => g.test(t.name, t.value));
    for (const t of mine) left.splice(left.indexOf(t), 1);
    if (mine.length) out.push({ id: g.id, title: g.title, tokens: mine });
  }
  return out;
}

// ── the sheet ────────────────────────────────────────────────────────

export function sheetOf(root: string, lib: Library, snapshots: Snapshots, opts: { name: string; css: string[] }): Sheet {
  const review = loadReview(root).items;
  const said = (id: string) => ({ verdict: review[id]?.verdict ?? null, thread: review[id]?.thread ?? [] });
  const candidates = lib.allCandidates();

  const items: SheetItem[] = lib.resolveAll().map((r) => {
    const e = r.entry;
    const c = candidates.find((c) => c.file === r.root.file && c.symbol === r.root.symbol);
    const why = unrenderable(lib, r);
    const render = why ? undefined : `/c/${e.slug}`;
    const item: SheetItem = {
      slug: e.slug,
      name: e.name,
      note: e.note,
      level: e.level ?? null,
      ...(c ? { kind: c.kind } : {}),
      status: r.status,
      ...(render ? { render } : { why }),
      examples: (e.examples ?? []).map((x) => x.name),
      ...said(e.slug),
    };
    const needs = render && !hasExamples(root, e) ? (lib.ws.props?.(r.root) ?? []).filter((p) => !p.optional && !p.callable && !(c?.kind !== "component" && SCREEN_PROPS.has(p.name))).map((p) => p.name) : [];
    if (needs.length) item.needs = needs;
    const approved = review[e.slug]?.approved;
    const snap = approved && snapshots.get(approved.snapshot);
    if (approved && snap) {
      item.approved = approved;
      const changes = snapshots.changes(snap);
      if (changes.own.length || changes.other.length) {
        item.changed = { ...changes, ...(render ? { before: `/c/${e.slug}?at=${snap.id}` } : {}) };
      }
    }
    return item;
  });

  const taken = new Set(lib.entries.map((e) => e.slug));
  const inbox = lib.unregistered().map((c) => ({ file: c.file, symbol: c.symbol, kind: c.kind, suggested: suggest(c, taken) }));

  return {
    name: opts.name,
    levels: LEVELS.map((level) => ({ level, title: LEVEL_TITLES[level] })),
    tokens: tokenItems(root, opts.css).map((t) => ({ ...t, ...said(t.id) })),
    items,
    inbox,
  };
}
