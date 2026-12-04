import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * The design sheet's review: a verdict and a thread per item, in the file gusteau keeps (`design/review.json`, or
 * wherever `.gusteau/project.yaml` says). mycelium writes what the user says on the sheet the same way gusteau's own
 * endpoint does, so `gusteau review` reads it unchanged; an approval also notes the snapshot it approved.
 */
export type Verdict = "approve" | "change" | "discuss";
export const VERDICTS: Verdict[] = ["approve", "change", "discuss"];

export interface Note {
  author: "you" | "claude" | string;
  text: string;
  at: string;
  images?: string[];
}

export interface ReviewItem {
  verdict?: Verdict | null;
  thread: Note[];
  /** The version the user last approved: a snapshot id (see snapshots.ts). */
  approved?: { snapshot: string; at: string };
}

export interface Review {
  items: Record<string, ReviewItem>;
}

/** gusteau's rule for where the review file is: project.yaml's `review:`, else design/, else an older .gusteau/. */
export function reviewPath(root: string): string {
  const yaml = join(root, ".gusteau", "project.yaml");
  if (existsSync(yaml)) {
    try {
      const set = (Bun.YAML.parse(readFileSync(yaml, "utf8")) as { review?: unknown } | null)?.review;
      if (typeof set === "string" && set) return resolve(root, set);
    } catch {
      // A project.yaml that doesn't parse names no review file.
    }
  }
  for (const p of ["design/review.json", ".gusteau/review.json"]) if (existsSync(join(root, p))) return join(root, p);
  return join(root, "design", "review.json");
}

export function loadReview(root: string): Review {
  const file = reviewPath(root);
  if (!existsSync(file)) return { items: {} };
  try {
    const r = JSON.parse(readFileSync(file, "utf8")) as Review;
    return { ...r, items: r.items ?? {} };
  } catch {
    return { items: {} };
  }
}

export function saveReview(root: string, review: Review): void {
  const file = reviewPath(root);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(review, null, 2)}\n`);
}

/** Pictures pasted into a note, as data URLs, saved beside the review file under shots/. */
function savePictures(root: string, id: string, images: unknown): string[] {
  const dir = join(dirname(reviewPath(root)), "shots");
  const out: string[] = [];
  for (const [i, data] of (Array.isArray(images) ? images : []).slice(0, 6).entries()) {
    const m = /^data:image\/(png|jpe?g|gif|webp);base64,(.+)$/.exec(String(data));
    if (!m) continue;
    const name = `${id.replace(/[^a-z0-9-]/gi, "")}-${Date.now()}-${i}.${m[1] === "jpeg" ? "jpg" : m[1]}`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), Buffer.from(m[2]!, "base64"));
    out.push(`shots/${name}`);
  }
  return out;
}

export interface Said {
  verdict?: string | null;
  text?: string;
  images?: unknown;
}

/**
 * What the user said on an item: a verdict (null takes it back), a note, pictures. `approved` is the snapshot an
 * approval keeps, when the item is a component that has one.
 */
export function say(root: string, id: string, said: Said, approved?: string): Review {
  const review = loadReview(root);
  const item = (review.items[id] ??= { thread: [] });
  item.thread ??= [];
  if (said.verdict !== undefined) {
    item.verdict = said.verdict && VERDICTS.includes(said.verdict as Verdict) ? (said.verdict as Verdict) : null;
    if (item.verdict === "approve" && approved) item.approved = { snapshot: approved, at: new Date().toISOString() };
  }
  const shots = savePictures(root, id, said.images);
  const text = (said.text ?? "").trim().slice(0, 4000);
  if (text || shots.length) item.thread.push({ author: "you", text, at: new Date().toISOString(), ...(shots.length ? { images: shots } : {}) });
  saveReview(root, review);
  return review;
}
