import { type FSWatcher, statSync, watch } from "node:fs";
import { join } from "node:path";
import { openWorkspace } from "./open.ts";
import type { Workspace } from "./types.ts";

/** Changes that aren't to the code: installs, build output, git, and mycelium's own files. */
const IGNORED = /(^|[\\/])(node_modules|\.git|\.next|\.turbo|dist|build|out|target|\.build|DerivedData|\.mycelium)([\\/]|$)/;

/**
 * Whether a watch event can be news to an analysis read at `since`. macOS reports writes made just before a
 * watcher started (a checkout, a copy) after it starts; a file last changed before the analysis was read is
 * already in it. The inode's change time counts, not the content's: `mv` keeps a file's mtime but not its ctime.
 * A file that's gone, or an event without a name, always counts, and so does one in the same millisecond.
 */
export function changedSince(root: string, file: string | null, since: number): boolean {
  if (!file) return true;
  try {
    return statSync(join(root, file)).ctimeMs >= since;
  } catch {
    return true;
  }
}

/**
 * Each project's code analysis, kept between calls by a long-running process (the MCP server, an embedding
 * harness) and dropped as soon as a file changes. Opening a large project takes seconds; a kept one, nothing.
 */
export class Workspaces {
  private open = new Map<string, { ws?: Workspace; opened: number; watcher?: FSWatcher }>();

  get(root: string): Workspace {
    let entry = this.open.get(root);
    if (!entry) {
      entry = { opened: 0 };
      const kept = entry;
      try {
        kept.watcher = watch(root, { recursive: true }, (_event, file) => {
          if (file && IGNORED.test(file)) return;
          if (kept.ws && changedSince(root, file, kept.opened)) kept.ws = undefined;
        });
      } catch {
        // No watching (an unsupported filesystem): nothing is kept, so every call reads the code afresh.
      }
      this.open.set(root, entry);
    }
    if (!entry.watcher) return openWorkspace(root);
    if (!entry.ws) {
      // Taken before reading, so a write made while the analysis loads still drops it.
      entry.opened = Date.now();
      entry.ws = openWorkspace(root);
    }
    return entry.ws;
  }

  close(): void {
    for (const e of this.open.values()) e.watcher?.close();
    this.open.clear();
  }
}
