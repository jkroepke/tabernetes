// What the host of the wasm kernel takes from jkroepke/v86 (BSD-2-Clause): the 9p server and
// its file system, and the network of fetch_network.js. From a checkout of the sources:
//   const v86 = await v86lib("/path/to/v86")
// A page bundles the same files (test/browser).
export async function v86lib(dir) {
  const base = dir.startsWith("/") ? "file://" + dir : dir;
  const load = (f) => import(new URL(f, base.endsWith("/") ? base : base + "/").href);
  const [p9, fs] = await Promise.all([load("lib/9p.js"), load("lib/filesystem.js")]);
  return { Virtio9p: p9.Virtio9p, FS: fs.FS, load };
}
