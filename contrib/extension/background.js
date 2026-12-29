// Keeps the script of the allowed pages (content.js) in line with the list of sites. The browser starts this file for the
// events below and stops it again: it holds no state.
import { addSite, isAllowed, patternOf, removeSite, sites } from "./sites.js";

const SCRIPT = { id: "sites", js: ["content.js"] };

let last = Promise.resolve();
/** One after the other: two at once would register the script twice. */
function inOrder(f) {
  last = last.then(f).catch((e) => console.error(e));
}

async function register() {
  const matches = [...new Set((await sites()).map(patternOf))];
  await chrome.scripting.unregisterContentScripts();
  if (matches.length) await chrome.scripting.registerContentScripts([{ ...SCRIPT, matches }]);
}

/** For the pages of these sites that are open already. */
async function inject(origins) {
  if (!origins.length) return;
  for (const tab of await chrome.tabs.query({ url: origins.map(patternOf) })) {
    // a tab may be gone, or show an error page
    if (origins.includes(URL.parse(tab.url)?.origin)) await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: SCRIPT.js }).catch(() => {});
  }
}

/** The user can take a permission back in the settings of the browser. */
async function dropRefused() {
  for (const site of await sites()) {
    if (!await chrome.permissions.contains({ origins: [patternOf(site)] })) await removeSite(site);
  }
}

// An update of the extension removes the registered script, and the one in an open page stops working.
chrome.runtime.onInstalled.addListener(() => inOrder(async () => {
  await dropRefused();
  await register();
  await inject(await sites());
}));
chrome.permissions.onRemoved.addListener(() => inOrder(dropRefused));
// The popup may be closed by the question of the browser. asked: the site that it was for
chrome.permissions.onAdded.addListener(() => inOrder(async () => {
  const { asked } = await chrome.storage.local.get("asked");
  await chrome.storage.local.remove("asked");
  if (asked && await chrome.permissions.contains({ origins: [patternOf(asked)] })) await addSite(asked);
}));
chrome.storage.local.onChanged.addListener(({ sites: change }) => {
  if (!change) return;
  inOrder(async () => {
    await register();
    await inject((change.newValue ?? []).filter((s) => !change.oldValue?.includes(s)));
  });
});

// frame.js asks which page it is in. Only the browser can say that: anybody may put the frame into a page.
chrome.runtime.onMessage.addListener((message, { id, tab }, answer) => {
  if (message !== "origin" || id !== chrome.runtime.id) return;
  const origin = URL.parse(tab?.url)?.origin;
  void isAllowed(origin).then((allowed) => answer(allowed ? origin : null));
  return true; // the answer comes later
});
