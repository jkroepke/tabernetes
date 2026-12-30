// node --test ctab/ktls.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { withKTLS, withKernelTLS } from "./ktls.ts";
import { layerIndex } from "../vm/host/tabfs.ts";

const ruler = "#".repeat(68) + "\n", rulers = ruler.repeat(4);
// the parts of the files of the distributions that matter
const debian = `HOME = .\n # Use this\nopenssl_conf = openssl_init\n[ new_oids ]\n[openssl_init]\nproviders = provider_sect\n[provider_sect]\ndefault = default_sect\n${rulers}[ ca ]\ndefault_ca = CA_default # x\n`;
const redhat = `openssl_conf = openssl_init\n[openssl_init]\nproviders = provider_sect\nssl_conf = ssl_module\n[ ssl_module ]\nsystem_default = crypto_policy\n[ crypto_policy ]\n.include = /etc/crypto-policies/back-ends/opensslcnf.config\n${rulers}[ ca ]\n`;

test("the option comes into the section that OpenSSL reads, and the file keeps its size", () => {
  let out = withKTLS(debian);
  assert.equal(out.length, debian.length);
  assert(out.includes("[openssl_init]\nssl_conf = tabernetes_ssl\nproviders"));
  assert(out.endsWith("[tabernetes_ssl]\nsystem_default = tabernetes_tls\n[tabernetes_tls]\ntabernetes.Options = KTLS\n"));
  // nothing but rulers is gone
  assert.deepEqual(debian.split("\n").filter((l) => !/^#{4,}$/.test(l) && !out.split("\n").includes(l)), []);
  out = withKTLS(redhat);
  assert.equal(out.length, redhat.length);
  assert(out.includes("[ crypto_policy ]\ntabernetes.Options = KTLS\n.include"));
  const noDefault = redhat.replace("system_default = crypto_policy\n", "");
  out = withKTLS(noDefault);
  assert.equal(out.length, noDefault.length);
  assert(out.includes("[ ssl_module ]\nsystem_default = tabernetes_tls\n") && out.endsWith("[tabernetes_tls]\ntabernetes.Options = KTLS\n"));
  // Debian 12 has the line of OpenSSL 3 as a comment
  out = withKTLS(debian.replace("\nproviders", "\n# providers"));
  assert(out.length === debian.length + 2 && out.includes("[openssl_init]\nssl_conf = tabernetes_ssl\n# providers"));
  // without a line end
  out = withKTLS(debian.trimEnd());
  assert(out.length === debian.length - 1 && out.includes("# x\n[tabernetes_ssl]"));
});

test("a file stays as it is: for OpenSSL 1.1.1, without room, with a section that is missing", () => {
  assert.equal(withKTLS(debian.replace(/^providers.*\n/m, "")), null);
  assert.equal(withKTLS(debian.replaceAll(ruler, "")), null);
  assert.equal(withKTLS(debian.replace("openssl_conf", "#openssl_conf")), null);
  assert.equal(withKTLS(redhat.replace("[ crypto_policy ]", "[ other ]")), null);
  assert.equal(withKTLS(""), null);
});

// a layer whose blob has the files one after the other; with async only read() has the bytes
function layer(files, { async = false } = {}) {
  const parts = [], entries = [];
  let at = 100;
  parts.push(Buffer.alloc(at));
  for (const [path, data] of Object.entries(files)) {
    const link = typeof data === "object"; // {to}: a symlink
    entries.push([path, link ? "2" : "0", 0o644, 0, 0, 1, link ? 0 : data.length, at, link ? data.to : ""]);
    if (!link) { parts.push(Buffer.from(data, "latin1")); at += data.length; }
  }
  const tar = new Uint8Array(Buffer.concat(parts)), index = layerIndex(entries);
  const blob = {
    has: () => !async,
    readInto(offset, dest) { assert(!async); const p = tar.subarray(offset, offset + dest.length); dest.set(p); return p.length; },
    read: async (offset, length) => tar.slice(offset, offset + length),
  };
  return { index: { size: index.length, into: (dest) => dest.set(index) }, blob, offset: (path) => entries.find(([p]) => p === path)[7], tar };
}
const mount = (layers) => { const own = withKernelTLS(layers); for (const l of own) l.index.into(new Uint8Array(l.index.size)); return own; };
async function read({ blob }, offset, length) {
  if (!blob.has(offset, length)) return Buffer.from(await blob.read(offset, length)).toString("latin1");
  const dest = new Uint8Array(length);
  assert.equal(blob.readInto(offset, dest), length);
  return Buffer.from(dest).toString("latin1");
}
const CNF = "etc/ssl/openssl.cnf", files = { "etc/a": "before", [CNF]: debian, "etc/z": "behind" }, nginx = layer({ "usr/sbin/nginx": "ELF" });

test("an image with nginx: the file is another one, however it is read", async () => {
  for (const async of [false, true]) {
    const l = layer(files, { async }), [own] = mount([l, nginx]), at = l.offset(CNF);
    assert.equal(await read(own, at + 40, 30), withKTLS(debian).slice(40, 70));
    assert.equal(await read(own, at, debian.length), withKTLS(debian));
    assert.equal(await read(own, l.offset("etc/a"), 6), "before");
    assert.equal(await read(own, l.offset("etc/z"), 6), "behind");
    // a run over several files, and what the store has stays
    assert.equal(await read(own, at - 6, debian.length + 12), `before${withKTLS(debian)}behind`);
    assert.equal(Buffer.from(l.tar.subarray(at, at + debian.length)).toString("latin1"), debian);
  }
});

test("other images stay as they are, also when they share a layer with one of nginx", async () => {
  const l = layer(files), at = l.offset(CNF), libpq = layer({ "usr/lib/aarch64-linux-gnu/libpq.so.5": { to: "libpq.so.5.17" } });
  // postgres:alpine and a package of Python
  const local = layer({ "usr/local/lib/libpq.so.5.17": "ELF" }), wheel = layer({ "usr/lib/python3/psycopg2_binary.libs/libpq-0da6fda4.so.5.17": "ELF" });
  const fedora = layer({ "usr/bin/nginx": "ELF" });
  const gone = layer({ "usr/sbin/.wh.nginx": "" });
  for (const [layers, changed] of [[[l], false], [[l, nginx], true], [[l, libpq], false], [[l, nginx, libpq], false], [[l, local, nginx], false], [[l, wheel, nginx], false], [[l, fedora], true], [[l, gone], false], [[l, nginx], true]]) {
    assert.equal(await read(mount(layers)[0], at, debian.length) !== debian, changed);
  }
});
