# Browser Extension

The extension **Tabernetes Sidecar** gets public container images for the pods in the tab, through the browser of
the visitor. A lab then needs no server at all: no [backend](Backend) and no [registry mirror](Registry%20Mirrors).

Registries send no CORS headers, so a page cannot read their answers. A browser lets an extension read them, for
the hosts that the user allowed. It works in Chrome, Edge (from version 137) and Firefox (from 153).

| Works | Does not work |
| --- | --- |
| Images of Docker Hub, `gcr.io`, `ghcr.io`, `quay.io` and `registry.k8s.io`, and the copies of Docker Hub on `public.ecr.aws/docker` and `mirror.gcr.io` | Private images, logins and other registries |
| Any page with `https://`, and `http://localhost` or `http://127.0.0.1` on every port | TCP, UDP and ping for the pods: an extension cannot open connections. See [Internet for pods](Internet%20for%20Pods) |

## For visitors

1. Install the extension from the store of [Chrome](https://chromewebstore.google.com/detail/tabernetes-sidecar/pbpeckhiikhabncppkhbfmdmbpbilalb) or [Edge](https://microsoftedge.microsoft.com/addons/detail/tabernetes-sidecar/finahdefkaknfjlogdcciahcalbljjel). In Firefox, install it [by hand](#install-by-hand).
2. Open the page of the lab and click the button of the extension in the toolbar.
3. Click **Allow this site** and confirm the question of the browser.

Chrome with **Enhanced Safe Browsing** warns at the installation that it does not trust the extension. It says that about
extensions of new developers: Google [trusts them only after a few months](https://security.googleblog.com/2021/06/new-protections-for-enhanced-safe.html)
in its store. What the extension may do, and what it does not, is under [Security](#security).

The page does not have to be loaded again: a pod that waits with `ImagePullBackOff` gets its image at its next try.
**Remove this site** in the same place takes it back.

The pulls count for the [limits of Docker Hub](Registry%20Mirrors#limits-of-docker-hub) of your own address, not
of an address that all visitors share. When Docker Hub says that there were too many, the extension asks `mirror.gcr.io`, a
copy of the popular images at Google.

### Install by hand

The extension is not in the store of Firefox yet. Until then, or to try a change, get the folder [`contrib/extension/`](https://github.com/jkroepke/tabernetes/tree/main/contrib/extension) of the repository.

- **Chrome, Edge:** open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the folder.
- **Firefox:** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on** and choose `manifest.json`.
  Firefox removes it when it closes.

## For creators of labs

A page finds the extension by itself. `findExtension` tells you whether the visitor has it, so that you can offer it:

```js
import { createCluster, findExtension } from "@jkroepke/tabernetes";

createCluster({ terminal: element, assets: "/tabernetes/" });

if (!(await findExtension())) {
  installHint.hidden = false;
  await findExtension({ wait: true }); // the visitor installed it and allowed this page
  installHint.hidden = true;
}
```

The extension is `"extension"` for the images in the option [`outgoing`](Outgoing%20Connections). By default, it comes
after the `backend` and before a Docker node, so it gets what the backend does not have or cannot get. The list changes that:

```js
outgoing: { images: ["extension", "backend", "node"] }, // the extension first
outgoing: { images: ["backend", "node"] },              // not at all
```

`findExtension` returns `{ name, version, registries }`, or `null` when there is no extension or the visitor did not allow the page.
The page cannot tell these two apart, so the hint should name both steps.

## The protocol

The page and the extension talk with `postMessage`. You need this only for an extension of your own.

```mermaid
sequenceDiagram
  participant page as Page of the lab
  participant script as content.js
  participant frame as frame.html, a frame of the extension
  participant registry as Registry
  Note over script: runs only on allowed sites
  script->>page: available
  page->>script: connect
  script->>frame: puts the frame into the page
  frame->>page: connected, with a MessagePort
  loop each request, on a port of its own
    page->>frame: { registry, repository, kind, reference }
    frame-->>page: { accepted: true }
    frame->>registry: GET, without cookies and logins
    registry-->>frame: 200
    frame-->>page: { status, headers, body }
  end
```

These messages are on the `window` of the page. All have `version: 1`:

| `type` | From | Meaning |
| --- | --- | --- |
| `tabernetes-sidecar:available` | extension | It works on this page from now on. The page may answer with `connect`. |
| `tabernetes-sidecar:connect` | page | Asks for a connection. Nobody answers on a site that is not allowed. |
| `tabernetes-sidecar:connected` | frame of the extension | Has `extension: { name, version, registries }` and one `MessagePort`. The page takes it only from an origin with `chrome-extension:` or `moz-extension:`. |

Each request has a `MessagePort` of its own. The page sends one end over the port of `connected`, and then one message on
the other end:

```js
const { port1, port2 } = new MessageChannel();
connection.postMessage(null, [port2]);
port1.onmessage = ({ data }) => console.log(data); // { accepted: true }, then { status: 200, headers, body } or { error }
port1.postMessage({ registry: "docker.io", repository: "library/nginx", kind: "manifests", reference: "alpine" });
```

- `accepted` comes at once. Without it, the page takes the next source after 3 seconds: the extension is gone.
- `kind` is `manifests`, with a tag or a digest as `reference`, or `blobs`, with a digest.
- `headers` has `content-type`, `content-length`, `docker-content-digest` and `retry-after`, if the registry sent them.
- `body` is a stream that moves to the page, so a large layer is never in memory as a whole.
- A port can go on to a worker, which then reads its answer without the page.

### An extension of your own

The folder [`contrib/extension/`](https://github.com/jkroepke/tabernetes/tree/main/contrib/extension) is the reference. It has
no build step: copy it, change the name, the icons and the `id` for Firefox in `manifest.json`, and it works with every page
of Tabernetes. For a registry more, add it to `registries.js`, and its hosts to `host_permissions` and `connect-src` in
`manifest.json`. A registry often sends the layers from another host.

## Security

- **You allow each site.** The browser runs no code of the extension on others, and they cannot see that it is installed.
- **A page names an image, never an address.** The extension builds the URL itself, for the registries of its list, and the
  browser refuses it all other hosts. So a page cannot reach your router or your company network with it.
- **No cookies and no logins.** Every request is anonymous. A page gets only what everybody can get.
- **Only GET**, for manifests and layers. A page cannot change anything in a registry.
- An allowed page can use up your anonymous limit at Docker Hub.
- The page checks the digest of what it gets.
- Firefox gives the frame of an extension an address that stays the same until you install it again. An allowed page
  can read it, and could recognise your browser by it on other sites. Allow only sites that you trust.

## Privacy

The extension collects nothing and sends nothing to its developer. It stores the list of the sites that you allowed, only
in your browser. When an allowed page needs an image, the extension asks the registry of that image for it, or
Google's copy of Docker Hub when you have reached the limit there. The registry sees your IP address and the name of the
image, as with `docker pull`, but not the page.

## Limits

- `registry.k8s.io` sends clients with an address of Amazon Web Services to storage that the extension may not
  reach. There, images of this registry fail.
- When you take back the permission in the settings of the browser, downloads that run already still finish.
