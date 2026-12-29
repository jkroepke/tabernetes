// The sites that may use the extension. The user allows each one in the popup.
//
// A site needs two things: its origin in the storage, and the host permission, which the browser asks for and which the
// user can take back in the settings of the browser. The storage alone knows the port of the URL. background.js removes
// a site from the storage when its permission is gone, because a frame in a page cannot ask for permissions in Firefox.

/** The match pattern of an origin, or null for a page that cannot use the extension. */
export function patternOf(origin) {
  const url = URL.parse(origin);
  if (!url || url.origin !== origin) return null;
  // http: only for a page on this computer, because anybody on the way could change another one
  const local = url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  return local || url.protocol === "https:" ? `${url.protocol}//${url.hostname}/*` : null;
}

export async function sites() {
  return (await chrome.storage.local.get({ sites: [] })).sites;
}

export async function isAllowed(origin) {
  return (await sites()).includes(origin);
}

export async function addSite(origin) {
  const all = await sites();
  if (!all.includes(origin)) await chrome.storage.local.set({ sites: [...all, origin] });
}

export async function removeSite(origin) {
  await chrome.storage.local.set({ sites: (await sites()).filter((s) => s !== origin) });
}
