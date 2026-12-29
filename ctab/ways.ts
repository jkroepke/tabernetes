// The ways to the images of the pods in their order (outgoing.images of createCluster, web/src/outgoing.ts).
import { mirrorFor, type Mirror } from "../vm/api/images.ts";
import type { ImageRef } from "../vm/api/public.ts";
import type { ImageWays, Registry } from "./types.ts";

/**
 * What to ask for an image, one after the other. undefined is the registry itself, always the last one.
 * @param through the mirror that a node of join --docker or the browser extension is for this image
 */
export function waysTo(ways: ImageWays, ref: Pick<ImageRef, "domain" | "repository">, through: { node: () => Mirror; extension: () => Mirror }): (Mirror | undefined)[] {
  // a node cannot reach a registry on the computer of the browser
  const local = /^(localhost|127\.[\d.]+)(:|$)/.test(ref.domain);
  const found = ways.map((way) => {
    if (way === "extension") return through.extension();
    return way !== "node" ? mirrorFor(way, ref) : local ? undefined : through.node();
  });
  return [...found.filter((m) => m !== undefined), undefined];
}

/** The first mirror of each registry: for the containerd of a node, and for helm, which try no other way. */
export function mirrorsIn(ways: ImageWays = []): Registry {
  return Object.assign({}, ...ways.filter((way) => typeof way !== "string").reverse()) as Registry;
}
