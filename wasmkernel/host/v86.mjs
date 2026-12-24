// What the host of the wasm kernel takes from jkroepke/v86 (BSD-2-Clause): the network of
// fetch_network.js.
//
//   const lib = await v86lib("/path/to/v86")              from a checkout of the sources
//   const lib = await import(".../dist/v86-host.mjs")     the bundle of mise.toml, without the
//                                                         debug code (what a page and the
//                                                         benchmarks use)
export async function v86lib(dir) {
  globalThis.DEBUG ??= false;
  const base = dir.startsWith("/") ? "file://" + dir : dir;
  const { FetchNetworkAdapter } = await import(new URL("src/browser/fetch_network.js", base.endsWith("/") ? base : base + "/").href);
  return { FetchNetworkAdapter };
}
