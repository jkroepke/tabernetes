// The popup of the button in the toolbar: allows the site of the tab, or takes that back.
import { addSite, isAllowed, patternOf, removeSite, sites } from "./sites.js";

const text = document.getElementById("text"), button = document.getElementById("button");
await chrome.storage.local.remove("asked"); // of a popup that was closed by the question
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const origin = URL.parse(tab?.url)?.origin ?? "", pattern = patternOf(origin);

function show(message, label, onclick) {
  text.textContent = message;
  button.hidden = !label;
  button.textContent = label ?? "";
  button.onclick = onclick;
}

async function allow() {
  // First of all: Firefox takes the question only right after the click. It may close the popup for it, and then
  // background.js goes on with the answer.
  const asked = chrome.permissions.request({ origins: [pattern] });
  await chrome.storage.local.set({ asked: origin });
  if (await asked) await addSite(origin);
  await chrome.storage.local.remove("asked");
  await render();
}

async function forbid() {
  await removeSite(origin);
  // another port of the same host may still need it
  if (!(await sites()).some((s) => patternOf(s) === pattern)) await chrome.permissions.remove({ origins: [pattern] });
  await render();
}

async function render() {
  if (!pattern) show("Open the page of a lab, then allow it here.");
  else if (await isAllowed(origin)) show(`${origin} may get images.`, "Remove this site", forbid);
  else show(`${origin} may not get images.`, "Allow this site", allow);
}
await render();
