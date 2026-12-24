// What the host of the wasm kernel takes from jkroepke/v86 (BSD-2-Clause): the 9p server and
// its file system, and the network of fetch_network.js.
//
//   const lib = await v86lib("/path/to/v86")              from a checkout of the sources
//   const lib = await import(".../dist/v86-host.mjs")     the bundle of build.sh, without the
//                                                         debug code (what a page and the
//                                                         benchmarks use)
export async function v86lib(dir) {
  globalThis.DEBUG ??= false;
  const base = dir.startsWith("/") ? "file://" + dir : dir;
  const load = (f) => import(new URL(f, base.endsWith("/") ? base : base + "/").href);
  const [p9, fs, fetchnet] = await Promise.all([load("lib/9p.js"), load("lib/filesystem.js"), load("src/browser/fetch_network.js")]);
  return { Virtio9p: p9.Virtio9p, FS: fs.FS, FetchNetworkAdapter: fetchnet.FetchNetworkAdapter };
}
