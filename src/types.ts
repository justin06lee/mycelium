/** Where a component starts: the declaration everything else is traced from. */
export interface RootRef {
  /** Path from the workspace root, always with forward slashes. */
  file: string;
  /** Declared name, or "default" for an anonymous default export. */
  symbol: string;
}

export type CandidateKind = "screen" | "layout" | "component";

/** A component the analyzer found in the code, registered or not. */
export interface Candidate extends RootRef {
  kind: CandidateKind;
  exported: boolean;
  default: boolean;
  line: number;
}

export interface Chunk {
  file: string;
  kind: "code" | "style" | "asset";
  /** 1-based inclusive line ranges; absent when the whole file belongs to the component. */
  ranges?: [number, number][];
  /** Source text, or undefined for binary or oversized assets. */
  text?: string;
  /** Fingerprint of the normalized content (comments and whitespace ignored). */
  hash: string;
}

/** Everything that makes up one component, traced from its root. */
export interface Slice {
  root: RootRef & { line: number; default: boolean };
  chunks: Chunk[];
  /** Roots of other registered components this one renders. */
  uses: RootRef[];
  /** Files it depends on that other code shares, so they are linked rather than included. */
  shared: string[];
  /** Fingerprint of the root declaration with its own name blanked, for rename detection. */
  shape: string;
  /** Normalized root declaration, for fuzzy matching when the shape changed too. */
  rootText: string;
}

export interface SliceOptions {
  /** Roots of other registered components: tracing stops there and records a "uses" link. */
  boundaries: RootRef[];
  /** Files pinned to the component by hand, included whole. */
  pins: string[];
}

/** One language's view of a workspace. The TS adapter is the first; Swift will be another. */
export interface Workspace {
  root: string;
  discover(): Candidate[];
  /** Undefined when the root no longer exists. */
  slice(root: RootRef, opts: SliceOptions): Slice | undefined;
  /** Files that import the root, from the workspace root. */
  usedBy(root: RootRef): string[];
  /** The root declaration's shape and normalized text, without tracing the rest. */
  rootShape(root: RootRef): { shape: string; rootText: string } | undefined;
  /** The props the root takes, from its declared type, for rendering it; undefined when it can't tell. */
  props?(root: RootRef): Prop[] | undefined;
  /** Every project file these files bring in, followed through imports (stylesheets' @imports too), themselves included. */
  inputs?(files: string[]): string[];
}

export interface Prop {
  name: string;
  optional: boolean;
  /** A function prop, such as onClose: the playground fills these in when an example leaves them out. */
  callable: boolean;
}

export interface Fingerprint {
  hash: string;
  files: Record<string, string>;
  shape: string;
  rootText: string;
}

/** Where a component sits on the design sheet, smallest first (atomic design). */
export const LEVELS = ["atom", "molecule", "organism", "template", "page"] as const;
export type Level = (typeof LEVELS)[number];

/** A registered component, stored as .mycelium/components/<slug>.json. */
export interface Entry {
  slug: string;
  name: string;
  /** Its level on the design sheet; left out, it waits under "unsorted". */
  level?: Level;
  aliases: string[];
  note: string;
  tags: string[];
  root: RootRef;
  pins: string[];
  /** Props to render it with in the playground, one set per example. */
  examples?: Example[];
  fingerprint?: Fingerprint;
  createdAt: string;
  updatedAt: string;
}

/** A named set of props a component renders with in `myc play`. */
export interface Example {
  name: string;
  props: Record<string, unknown>;
}

/** How components render in `myc play`. Paths are from the project root. */
export interface Render {
  /** A provider component every render is wrapped in, as `file#Symbol`. */
  wrapper?: string;
  /** Stylesheets loaded on every render, such as the app's global CSS. Defaults to what the app's entry imports. */
  css?: string[];
  /** Modules run before anything else, e.g. to fake a desktop app's window.api. Defaults to .mycelium/setup.ts(x). */
  setup?: string[];
}

/** .mycelium/config.json: project-wide settings. */
export interface Config {
  render?: Render;
  /**
   * Render settings for the components under a folder, such as one app of a monorepo: `{ "apps/web": { "render":
   * {…} } }`. The longest folder that holds a component's root file wins, its fields over the top-level ones.
   */
  packages?: Record<string, { render?: Render }>;
}
