/** Wasm files imported `with { type: "file" }`: a path that also works inside the compiled binary. */
declare module "*.wasm" {
  const path: string;
  export default path;
}

/** Stylesheets imported `with { type: "text" }`: their text, bundled into the binary. */
declare module "*.css" {
  const text: string;
  export default text;
}
