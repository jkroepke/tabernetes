// summary of the events since t0, per pair and kind
module.exports = async function summary(logs, tab, from, t0) {
  const m = new Map();
  for (const f of from) for (const l of (await logs(tab, f).catch((e) => "")).split("\n")) {
    const [t, target, kind, what, ...rest] = l.split(" "); if (!(Number(t) >= t0) || !kind) continue;
    const k = `${f} -> ${target}`; if (!m.has(k)) m.set(k, {}); const e = (m.get(k)[kind] ??= { out: 0, n: 0, broken: "", open: false, max: 0, sent: 0, got: 0 });
    const s = rest.join(" "), at = ((Number(t) - t0) / 1000).toFixed(1);
    if (what === "down") { e.n++; e.open = true; e.why = `${s.replace(/ \(last.*/, "")}@${at}`; }
    if (what === "up") { e.open = false; e.out = Math.max(e.out, parseInt(s.replace("after ", ""))); }
    if (what === "broken") e.broken = `BROKEN ${s.replace(/ after .*/, "")}@${at}`;
    if (what === "stat") { const x = s.match(/sent (\d+) got (\d+) avg \d+ max (\d+)/); if (x) { e.sent += +x[1]; e.got += +x[2]; e.max = Math.max(e.max, +x[3]); } }
    if (what === "CORRUPT") e.corrupt = true;
  }
  return [...m].map(([k, v]) => `${k.padEnd(24)} ${["hold", "new", "udp", "ping"].filter((x) => v[x]).map((x) => { const e = v[x]; return `${x}: ${e.open ? "STILL DOWN " + e.why : e.n ? `out ${(e.out / 1000).toFixed(1)}s` + (e.n > 1 ? ` (${e.n}x)` : "") : "ok"}${e.broken ? " " + e.broken : ""} ${e.got}/${e.sent} max${e.max}ms${e.corrupt ? " CORRUPT" : ""}`; }).join(" | ")}`).join("\n");
};
