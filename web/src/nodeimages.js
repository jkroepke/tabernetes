// The images of a node in the tab (vmnode.js). The memory of its VM is too small for the images that containerd
// pulls, and the image store of the browser has room for them: the layers are there once, for the pods of the tabs
// and for the nodes. The agent of the node asks for them over HTTP (node/agent/snapshots.go), which ends here:
//
//   GET  /layers/<digest>?image=<name>@<digest>  answers once the machine can read this layer of the image. The
//                                                digest is the one of the manifest, not of an index
//   GET  /layers/<digest>?file=<path>            the same for a layer that is a file of the node image
//   POST /layers/<digest>                        the same for a layer that is the body of the request
//   GET  /mounts/<digest>,<digest>,...           the number of a mount of these layers, the lowest one first:
//                                                mount -t tabfs -o index=<number>
//   GET  /mounts/late                            the same for the late layers of the node image, once they are there
//   GET  /<path>                                 a file of the late layers of the node image

/**
 * @param {object} o
 * @param {import("../../wasmkernel/api/images.mjs").Images} o.images
 * @param {import("../../wasmkernel/api/machine.mjs").Machine} o.machine
 * @param {(image: object) => Promise<{layers: object[]}>} o.open opens the layers of an image for the machine
 * @param {(path: string) => Promise<Blob | null>} o.file a file of the late layers of the node image
 * @param {() => Promise<{layers: object[]}>} o.late these layers, once all of them are there
 * @returns {(url: URL, options: {body?: Uint8Array}) => Promise<Response>}
 */
export function nodeImages({ images, machine, open, file, late }) {
  const layers = new Map(); // digest -> what the machine reads
  const pulls = new Map(); // image or digest -> promise
  // A pull that failed is tried again at the next request.
  const once = (key, pull) => {
    if (!pulls.has(key)) pulls.set(key, pull().finally(() => pulls.delete(key)));
    return pulls.get(key);
  };
  const keep = async (image) => {
    const opened = await open(image);
    image.layers.forEach(({ id }, i) => layers.set(id, opened.layers[i]));
  };

  async function layer(digest, { searchParams }, body) {
    const image = searchParams.get("image"), path = searchParams.get("file");
    if (layers.has(digest)) return;
    if (image) {
      await once(image, async () => keep(await images.get(image, { anyPlatform: true }) ?? await images.pull(image, { anyPlatform: true, parts: true })));
      if (!layers.has(digest)) throw new Error(`${image} has no layer ${digest}`);
      return;
    }
    const own = async () => {
      const f = path ? await file(path) : new Blob([body]);
      if (!f) throw new Error(`the node image has no ${path}`);
      return f;
    };
    await once(digest, async () => keep({ layers: [await images.layer(digest, own)] }));
  }

  return async (url, { body } = {}) => {
    const [, what, rest] = url.pathname.match(/^\/(layers|mounts)\/(.+)/) ?? [];
    try {
      if (what === "layers") {
        await layer(rest, url, body);
        return new Response("");
      }
      if (what === "mounts") {
        const wanted = rest === "late" ? (await open(await late())).layers : rest.split(",").map((digest) => layers.get(digest));
        if (!wanted.every(Boolean)) throw new Error("a layer is not there");
        return new Response(String(machine.share({ layers: wanted })));
      }
      const f = await file(url.pathname.slice(1));
      return f ? new Response(f) : new Response(null, { status: 404 });
    } catch (e) {
      return new Response(`${e?.message || e}\n`, { status: 502 });
    }
  };
}
