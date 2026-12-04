import { basename, extname } from "node:path";
import { words } from "./search.ts";
import type { Candidate } from "./types.ts";

export function humanize(slug: string): string {
  const s = words(slug).join(" ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** A slug for a candidate: its name for components, its route for Next.js pages and layouts. */
export function suggest(c: Candidate, taken: Set<string>): string {
  let base: string;
  if (c.file.endsWith(".go")) {
    // A view method is named for itself, not its receiver; a model called just "model" by its package.
    const name = c.symbol.slice(c.symbol.lastIndexOf(".") + 1);
    base = words(name).join("-");
    if (base === "model") base = [...words(c.file.split("/").at(-2) ?? ""), "model"].join("-");
  } else if (c.kind === "component" || !/\.[cm]?[jt]sx?$/.test(c.file)) {
    base = words(c.symbol === "default" ? basename(c.file, extname(c.file)) : c.symbol).join("-");
  } else {
    const parts = c.file.split("/");
    const at = Math.max(parts.lastIndexOf("app"), parts.lastIndexOf("pages"));
    const route = parts
      .slice(at + 1, -1)
      .filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith("@"))
      .flatMap(words);
    const name = basename(c.file, extname(c.file));
    if (parts[at] === "pages" && name !== "index" && !name.startsWith("_")) route.push(...words(name));
    if (route.length === 0) route.push(c.kind === "layout" ? "root" : "home");
    base = [...route, c.kind === "layout" ? "layout" : "page"].join("-");
  }
  base ||= "component";
  let slug = base;
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
  taken.add(slug);
  return slug;
}

