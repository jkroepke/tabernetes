// Kernel TLS for nginx in the images as they are: OpenSSL lets the kernel of the pod encrypt a connection, which
// gives it to Web Crypto (vm/host/gcm.ts), when its configuration has the option KTLS. So the openssl.cnf of an
// image with nginx gets this option on its way into the kernel. The store keeps the layer as it is.
//
// Not all images: a program that takes the socket functions of OpenSSL and replaces only read and write breaks with
// kernel TLS, because the kernel has to know which records are no data. libpq does that before version 18, so no TLS
// connection of PostgreSQL 16 and 17 worked, and librabbitmq. An image with nginx and one of them stays as it is. They
// can be anywhere (/usr/local/lib of postgres:alpine, the packages of Python bring their own), so any name with them counts.
//
// The file changes while a program reads it, not when the pod starts: its layer may still be on its way. The size
// is in the index of the layer before that, so the file keeps it, and the rulers of its comments ("#####") are
// shorter instead. Every container pays for the search in the index, below a millisecond.
//
// A file that the user mounts, or OPENSSL_CONF in the environment, wins as always.
import { findInIndex, nameInIndex } from "../vm/host/tabfs.ts";
import type { MachineImage } from "./types.ts";

// Alpine, Debian and Ubuntu; Red Hat, Fedora and Amazon Linux
const FILES = ["etc/ssl/openssl.cnf", "etc/pki/tls/openssl.cnf"];
// Not OpenResty, which has an OpenSSL of its own that reads no file of these. usr/bin: Fedora, where usr/sbin is a link
const NGINX = ["usr/sbin/nginx", "usr/bin/nginx", "usr/local/nginx/sbin/nginx", "opt/bitnami/nginx/sbin/nginx"];
const BREAKS = ["libpq", "librabbitmq"];
const MAX_SIZE = 1 << 18;
const RULER = /^#{12,}$/gm, SHORT = 8;

// OpenSSL ignores what is before the dot, so an "Options" that the image has stays. SSL_CTX_new reads the section.
const OPTION = "tabernetes.Options = KTLS\n";

/**
 * The text of an openssl.cnf with kernel TLS turned on, as long as before; or null when it stays as it is: it is not for
 * OpenSSL 3, whose file has "providers", in Debian 12 as a comment (OpenSSL 1.1.1 does not know the option), or has too
 * few rulers.
 */
export function withKTLS(text: string): string | null {
  // where the lines of a section begin, and the value of a name in it. The name before the first section has it for all.
  const section = (name: string) => {
    const head = new RegExp(`^[ \\t]*\\[[ \\t]*${name.replace(/[^\w]/g, "\\$&")}[ \\t]*\\][^\\n]*\\n`, "m").exec(text);
    return head && head.index + head[0].length;
  };
  const value = (from: number, name: string) => {
    const rest = text.slice(from), end = rest.search(/^[ \t]*\[/m);
    return [...(end < 0 ? rest : rest.slice(0, end)).matchAll(new RegExp(`^[ \\t]*${name}[ \\t]*=[ \\t]*([\\w.-]+)[ \\t\\r]*(?:#.*)?$`, "gm"))].pop()?.[1];
  };
  const init = value(0, "openssl_conf"), from = init && section(init);
  if (!from || !/^[ \t#]*providers[ \t]*=/m.test(text)) return null;
  const more: [number, string][] = []; // [where, what]
  let end = text.endsWith("\n") ? "" : "\n";
  // Follows openssl_conf -> ssl_conf -> system_default, and makes what is missing. A new name comes first in its
  // section, so one of a file that the section includes wins.
  const follow = (at: number, name: string, fresh: string): number | null => {
    const next = value(at, name);
    if (next) return section(next);
    more.push([at, `${name} = ${fresh}\n`]);
    end += `[${fresh}]\n`;
    return -1; // at the end
  };
  const ssl = follow(from, "ssl_conf", "tabernetes_ssl");
  if (ssl === null) return null;
  if (ssl < 0) end += "system_default = tabernetes_tls\n[tabernetes_tls]\n" + OPTION;
  else {
    const tls = follow(ssl, "system_default", "tabernetes_tls");
    if (tls === null) return null;
    if (tls < 0) end += OPTION;
    else more.push([tls, OPTION]);
  }
  if (end.length > 1) more.push([text.length, end]);
  let over = more.reduce((n, [, s]) => n + s.length, 0);
  let out = "", done = 0;
  for (const [at, s] of more.sort(([a], [b]) => a - b)) { out += text.slice(done, at) + s; done = at; }
  out = (out + text.slice(done)).replace(RULER, (ruler) => {
    const cut = Math.min(over, ruler.length - SHORT);
    over -= cut;
    return ruler.slice(cut);
  });
  return over ? null : out;
}

// a character per byte: the file may have any encoding
const textOf = (b: Uint8Array) => {
  let s = "";
  for (let i = 0; i < b.length; i += 4096) s += String.fromCharCode(...b.subarray(i, i + 4096));
  return s;
};
const changed = (file: Uint8Array) => {
  const text = withKTLS(textOf(file));
  if (text === null) return file;
  const out = new Uint8Array(text.length);
  for (let i = 0; i < out.length; i++) out[i] = text.charCodeAt(i);
  return out;
};

type Layer = MachineImage["layers"][number];
interface Found { nginx: boolean; breaks: boolean; left: number }

/**
 * The layers of an image for one mount, whose programs then use kernel TLS if the image is for it. The kernel reads
 * the indexes of all of them when it mounts them, and files only after that.
 */
export function withKernelTLS(layers: Layer[]): Layer[] {
  if (!globalThis.crypto?.subtle) return layers; // no secure context: the kernel would encrypt by itself
  const found: Found = { nginx: false, breaks: false, left: layers.length };
  return layers.map((l) => layerWithKTLS(l, found));
}

function layerWithKTLS({ index, blob }: Layer, found: Found): Layer {
  let files: { offset: number; size: number; data?: Uint8Array }[] = [], seen = false;
  const at = (offset: number, length: number) => (found.nginx && !found.breaks && !found.left ? files.find((f) => offset < f.offset + f.size && offset + length > f.offset) : undefined);
  // the bytes of f over what dest has from offset on
  const put = (f: { offset: number }, data: Uint8Array, offset: number, dest: Uint8Array) => {
    const from = Math.max(offset, f.offset), to = Math.min(offset + dest.length, f.offset + data.length);
    dest.set(data.subarray(from - f.offset, to - f.offset), from - offset);
  };
  const base = (offset: number, dest: Uint8Array) => {
    if (!blob.data) return blob.readInto!(offset, dest);
    const part = blob.data.subarray(offset, offset + dest.length);
    dest.set(part);
    return part.length;
  };
  // blob.has and blob.readInto change once the layer is there (parts.ts), so nothing keeps them
  const ready = (offset: number, length: number) => !!blob.data || (!!blob.readInto && (!blob.has || blob.has(offset, length)));
  const own: typeof blob = {
    has(offset, length) {
      const f = at(offset, length);
      return ready(offset, length) && (!f || !!f.data || ready(f.offset, f.size));
    },
    readInto(offset, dest) {
      const n = base(offset, dest), f = at(offset, dest.length);
      if (!f) return n;
      if (!f.data) {
        const file = new Uint8Array(f.size);
        if (base(f.offset, file) !== f.size) return n;
        f.data = changed(file);
      }
      put(f, f.data, offset, dest);
      return n;
    },
    async read(offset, length) {
      const f = at(offset, length), got = await blob.read!(offset, length);
      if (!f) return got;
      f.data ??= changed(await blob.read!(f.offset, f.size));
      const dest = got.slice();
      put(f, f.data, offset, dest);
      return dest;
    },
    ended: () => blob.ended?.(),
  };
  return {
    index: {
      size: index.size,
      into(dest) {
        index.into(dest);
        if (seen) return;
        seen = true;
        found.left--;
        const has = (path: string) => findInIndex(dest, path) !== null;
        found.nginx ||= NGINX.some(has);
        found.breaks ||= nameInIndex(dest, BREAKS);
        files = FILES.map((path) => findInIndex(dest, path)).filter((f) => f !== null && f.size > 0 && f.size <= MAX_SIZE) as typeof files;
      },
    },
    blob: own,
  };
}
