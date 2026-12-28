// Whether a control plane of the page runs already, for a page that asks before
// it boots or joins one. A page cannot look for a shared worker without starting
// it, so the worker holds a Web Lock while tabs can join it, and every tab
// holds one of its own (tabs.ts).

const TAB = "tabernetes-tab-";
export const tabLock = (id: string) => TAB + id;
/** the lock of the worker with this URL: another build is another cluster */
export const clusterLock = (url: string) => `tabernetes-cluster ${url}`;

// running resolves to null, or to the number of tabs that are in the cluster:
// none for the moment after the last one closed (extendedLifetime in tabs.ts).
export async function running(url: string | undefined) {
  if (typeof SharedWorker !== "function" || !navigator.locks?.query) return null; // a cluster per tab
  const { held } = await navigator.locks.query();
  if (!held!.some((l) => l.name === clusterLock(url!))) return null;
  return { tabs: held!.filter((l) => l.name!.startsWith(TAB)).length };
}
