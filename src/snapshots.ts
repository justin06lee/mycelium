import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import type { Library } from "./engine.ts";
import { codeTokens, hash, normalizeStyle } from "./fingerprint.ts";

/** Where snapshots are kept: on this machine only, so the folder ignores itself. */
export const SNAPSHOT_DIR = ".mycelium/snapshots";

/** One file as a snapshot holds it: its bytes by content, and a hash that ignores comments and formatting. */
export interface SnapFile {
  blob: string;
  norm: string;
}

/**
 * A component as it was when the user approved it: every project file its render used, so it can be drawn again
 * beside what it is now, and its own files put back.
 */
export interface Snapshot {
  id: string;
  slug: string;
  at: string;
  /** Path from the root to the file as it was. */
  files: Record<string, SnapFile>;
  /** The component's own files, whole: what "keep old" may put back. The rest it shares with other code. */
  own: string[];
}

/** What changed since a snapshot: the component's own files, and the files it shares or draws on (tokens, helpers). */
export interface Changes {
  own: string[];
  other: string[];
}

const CODE = /\.[cm]?[jt]sx?$/;
const STYLE = /\.(css|scss|sass|less)$/;

/** A hash of what a file says: code as tokens, styles without comments or spacing, anything else as bytes. */
function normOf(file: string, bytes: Buffer): string {
  if (CODE.test(file)) return hash(codeTokens(bytes.toString("utf8")).join(" "));
  if (STYLE.test(file)) return hash(normalizeStyle(bytes.toString("utf8")));
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

export class Snapshots {
  readonly dir: string;

  constructor(readonly root: string) {
    this.dir = join(root, SNAPSHOT_DIR);
  }

  private ensure(): void {
    mkdirSync(join(this.dir, "blobs"), { recursive: true });
    if (!existsSync(join(this.dir, ".gitignore"))) writeFileSync(join(this.dir, ".gitignore"), "*\n");
  }

  /**
   * Keeps a component as it is now. `extra` are files its render also loads (global CSS, a wrapper, setup, its
   * example file); everything they and its root bring in through imports comes along. The same state gives the
   * same id, so approving twice keeps one snapshot.
   */
  take(lib: Library, slug: string, extra: string[] = []): Snapshot | undefined {
    const r = lib.resolve(slug);
    if (!r?.slice) return undefined;
    const sliceFiles = r.slice.chunks.map((c) => c.file);
    const shared = r.slice.shared.map((s) => s.split("#")[0]!);
    const start = [r.root.file, ...sliceFiles, ...extra].filter((f) => existsSync(join(this.root, f)));
    const traced = lib.ws.inputs?.(start) ?? [...start, ...shared];
    const all = [...new Set([...traced, ...sliceFiles, ...extra])].filter((f) => existsSync(join(this.root, f))).sort();

    this.ensure();
    const files: Record<string, SnapFile> = {};
    for (const f of all) {
      const bytes = readFileSync(join(this.root, f));
      const blob = createHash("sha256").update(bytes).digest("hex");
      const path = join(this.dir, "blobs", blob);
      if (!existsSync(path)) writeFileSync(path, bytes);
      files[f] = { blob, norm: normOf(f, bytes) };
    }
    const own = r.slice.chunks.filter((c) => !c.ranges).map((c) => c.file);
    const id = hash(`${slug}\n${Object.entries(files).map(([f, s]) => `${f}:${s.blob}`).join("\n")}`).slice(0, 12);
    const snap: Snapshot = { id, slug, at: new Date().toISOString(), files, own };
    const path = join(this.dir, `${id}.json`);
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8")) as Snapshot;
    writeFileSync(path, JSON.stringify(snap, null, 2) + "\n");
    return snap;
  }

  get(id: string): Snapshot | undefined {
    if (!/^[a-f0-9]+$/.test(id)) return undefined;
    const path = join(this.dir, `${id}.json`);
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Snapshot) : undefined;
  }

  /** A file's bytes as the snapshot holds them. */
  bytes(snap: Snapshot, file: string): Buffer | undefined {
    const f = snap.files[file];
    const path = f && join(this.dir, "blobs", f.blob);
    return path && existsSync(path) ? readFileSync(path) : undefined;
  }

  /** Which of the snapshot's files say something else now (or are gone). Comments and formatting don't count. */
  changes(snap: Snapshot): Changes {
    const out: Changes = { own: [], other: [] };
    for (const [file, was] of Object.entries(snap.files)) {
      const path = join(this.root, file);
      const now = existsSync(path) ? normOf(file, readFileSync(path)) : undefined;
      if (now !== was.norm) (snap.own.includes(file) ? out.own : out.other).push(file);
    }
    return out;
  }

  /**
   * "Keep old": puts the component's own files back as the snapshot holds them. Files it shares with other code
   * are left alone, since putting them back would undo other components too; they are returned as `skipped`.
   */
  restore(snap: Snapshot): { restored: string[]; skipped: string[] } {
    const { own, other } = this.changes(snap);
    const restored: string[] = [];
    for (const file of own) {
      const bytes = this.bytes(snap, file);
      if (!bytes) continue;
      mkdirSync(dirname(join(this.root, file)), { recursive: true });
      writeFileSync(join(this.root, file), bytes);
      restored.push(file);
    }
    return { restored, skipped: other };
  }
}

/** The loader Bun.build needs for a file's text, by its extension. */
export function loaderOf(file: string): "tsx" | "ts" | "jsx" | "js" | "css" | "json" | "text" {
  const ext = extname(file).slice(1);
  if (ext === "tsx" || ext === "ts" || ext === "jsx" || ext === "css" || ext === "json") return ext;
  if (/^[cm]?js$/.test(ext)) return "js";
  if (/^[cm]ts$/.test(ext)) return "ts";
  return "text";
}
