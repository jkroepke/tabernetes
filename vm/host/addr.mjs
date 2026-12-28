// Addresses and names in what a machine sends.

// ip4 is the address in the four bytes of a packet, ip4u the number of these bytes.
export const ip4 = (s) => new Uint8Array(s.split(".").map(Number));
export const ip4u = (a) => ((a[0] << 24) | (a[1] << 16) | (a[2] << 8) | a[3]) >>> 0;

// qname reads the name of the first question of a DNS query, in lower case.
export function qname(q) {
  const name = [];
  let i = 12;
  while (i < q.length && q[i]) {
    const n = q[i];
    if (n > 63 || i + 1 + n > q.length) return null;
    name.push(String.fromCharCode(...q.subarray(i + 1, i + 1 + n)));
    i += 1 + n;
  }
  return name.join(".").toLowerCase();
}
