# AGENTS.md of contrib/extension/

The user docs and the protocol are in `docs/Browser Extension.md`. Joe wants it small, secure and modern, with Manifest
V3 only (2026-12-29), and publishes it himself: agents prepare packages and texts, and never upload.

- **Plain JavaScript without a build**, unlike the code of the page: the reviewers of the stores and the creators
  of labs read what runs. ESLint checks it.
- **A page names an image, never a URL.** Chrome's docs warn of extensions that fetch what a page asks for. Do not add a
  kind of request that takes a URL. The hosts are in three places: `registries.js`, `host_permissions` and `connect-src`.
- **Docker Hub's limit** (Joe, 2026-12-29): on a 429 of the registry or its token server, `mirror.gcr.io` is asked, like in
  `contrib/cloudflare/`. It has only popular images and says 429 for others too, so then the page gets the first answer.
  `mirror.gcr.io` and `gcr.io` send their layers from their own host.
- **Why a frame**: only messages between windows can carry a `ReadableStream` and ports. The messages of the extension
  API are JSON, so the background script cannot send a layer.
- **Who the page is** says the browser (`sender.tab.url` in `background.js`), not the page. The second argument of
  `postMessage` in `frame.js` makes sure that the parent of the frame is that page.
- **The background script** exists because browsers forget registered content scripts with every update of the
  extension, and because a frame in a web page has no `chrome.permissions` in Firefox. It holds no state.
- **Two packages** (`mise run extension`), one for Chrome and Edge, one for Firefox: Firefox needs `background.scripts`.
  Edge's store refuses it, and Chrome has no use for it. Everything but the manifest is the same.
- `credentialless` of the frame: without it, Chromium refuses the frame in a cross-origin isolated page. The keys
  `cross_origin_*_policy` of the manifest did not help.
- The frame has a size of 1px and is not hidden: Chrome gives frames that it does not draw less CPU time.
- A match pattern has no port. So the storage has the origins, and `content.js` checks them.
- Firefox: `use_dynamic_url` does nothing (bug 1713196), so an allowed page can learn the UUID of the installation.
- Test: `e2e/extension.cjs`, in Chromium and Firefox, against the real registries: their hosts change. A new version needs
  a new `version` in `manifest.json`, or the stores refuse it. The question of the browser itself is not tested.
