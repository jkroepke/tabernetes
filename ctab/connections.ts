// The connections to the images of the pods in their order (outgoing.images of createCluster, web/src/outgoing.ts).
import { mirrorFor, type Mirror } from "../vm/api/images.ts";
import type { ImageRef } from "../vm/api/public.ts";
import type { ImageConnections, Registry } from "./types.ts";

/**
 * What to ask for an image, one after the other. undefined is the registry itself, always the last one.
 * @param through the mirror that a node of join --docker or the browser extension is for this image
 */
export function connectionsFor(connections: ImageConnections, ref: Pick<ImageRef, "domain" | "repository">, through: { node: () => Mirror; extension: () => Mirror }): (Mirror | undefined)[] {
  // a node cannot reach a registry on the computer of the browser
  const local = /^(localhost|127\.[\d.]+)(:|$)/.test(ref.domain);
  const found = connections.map((connection) => {
    if (connection === "extension") return through.extension();
    return connection !== "node" ? mirrorFor(connection, ref) : local ? undefined : through.node();
  });
  return [...found.filter((m) => m !== undefined), undefined];
}

/** The mirrors of each registry in their order, for the containerd of a node. */
export function allMirrorsIn(connections: ImageConnections = []): Record<string, Mirror[]> {
  const all: Record<string, Mirror[]> = {};
  for (const connection of connections) {
    if (typeof connection !== "string") for (const [name, mirror] of Object.entries(connection)) (all[name] ??= []).push(mirror);
  }
  return all;
}

/** The first mirror of each registry: for helm, which tries no other one. */
export function mirrorsIn(connections: ImageConnections = []): Registry {
  return Object.assign({}, ...connections.filter((connection) => typeof connection !== "string").reverse()) as Registry;
}
