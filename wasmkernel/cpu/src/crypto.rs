// SPDX-License-Identifier: MIT
//! AES, SHA-1, SHA-256 and the polynomial multiplication of 64 bits.

use crate::Regs;

pub unsafe fn init() {
    crate::interp::init_crc();
}

pub fn pmull64(a: u64, b: u64) -> [u64; 2] {
    // four bits of b at a time, with the 16 multiples of a
    let mut t = [0u128; 16];
    t[1] = a as u128;
    let mut i = 2;
    while i < 16 {
        t[i] = t[i / 2] << 1;
        t[i + 1] = t[i] ^ t[1];
        i += 2;
    }
    let mut r = 0u128;
    let mut k = 64;
    while k != 0 {
        k -= 4;
        r = r << 4 ^ t[(b >> k & 15) as usize];
    }
    [r as u64, (r >> 64) as u64]
}

const fn xtime(x: u8) -> u8 {
    (x << 1) ^ (if x & 0x80 != 0 { 0x1b } else { 0 })
}

const fn gmul(mut a: u8, mut b: u8) -> u8 {
    let mut p = 0;
    while b != 0 {
        if b & 1 != 0 {
            p ^= a;
        }
        a = xtime(a);
        b >>= 1;
    }
    p
}

/// the S-box of AES and its inverse
const fn sboxes() -> ([u8; 256], [u8; 256]) {
    let (mut s, mut inv) = ([0u8; 256], [0u8; 256]);
    let mut x = 0;
    while x < 256 {
        // the inverse in GF(2^8): x^254
        let mut y = 1u8;
        let mut k = 0;
        while k < 254 {
            y = gmul(y, x as u8);
            k += 1;
        }
        let v = y ^ y.rotate_left(1) ^ y.rotate_left(2) ^ y.rotate_left(3) ^ y.rotate_left(4) ^ 0x63;
        s[x] = v;
        inv[v as usize] = x as u8;
        x += 1;
    }
    (s, inv)
}

static SBOX: ([u8; 256], [u8; 256]) = sboxes();

fn bytes(v: [u64; 2]) -> [u8; 16] {
    let mut b = [0u8; 16];
    b[..8].copy_from_slice(&v[0].to_le_bytes());
    b[8..].copy_from_slice(&v[1].to_le_bytes());
    b
}

fn words(b: [u8; 16]) -> [u64; 2] {
    let (mut lo, mut hi) = ([0u8; 8], [0u8; 8]);
    lo.copy_from_slice(&b[..8]);
    hi.copy_from_slice(&b[8..]);
    [u64::from_le_bytes(lo), u64::from_le_bytes(hi)]
}

/// `xtime` of eight bytes
fn xtime8(x: u64) -> u64 {
    (x & 0x7f7f_7f7f_7f7f_7f7f) << 1 ^ (x >> 7 & 0x0101_0101_0101_0101) * 0x1b
}

/// both words of 32 bits rotated right by 8, 16 or 24 bits
fn ror32(x: u64, n: u32) -> u64 {
    let low = (0xffff_ffffu64 >> n) * 0x1_0000_0001;
    x >> n & low | x << (32 - n) & !low
}

/// MixColumns of two columns
fn mix(a: u64) -> u64 {
    let b = ror32(a, 8);
    xtime8(a ^ b) ^ b ^ ror32(a, 16) ^ ror32(a, 24)
}

/// AESE, AESD, AESMC, AESIMC
pub unsafe fn aes(r: *mut Regs, insn: u32) -> bool {
    let (rd, rn) = ((insn & 31) as usize, ((insn >> 5) & 31) as usize);
    let n = bytes((*r).v[rn]);
    let d = bytes((*r).v[rd]);
    let mut out = [0u8; 16];
    match (insn >> 12) & 31 {
        4 => {
            for i in 0..16 {
                let j = (i + 4 * (i & 3)) & 15;
                out[i] = SBOX.0[(d[j] ^ n[j]) as usize];
            }
        }
        5 => {
            for i in 0..16 {
                let j = (i + 16 - 4 * (i & 3)) & 15;
                out[i] = SBOX.1[(d[j] ^ n[j]) as usize];
            }
        }
        6 => {
            let v = (*r).v[rn];
            (*r).v[rd] = [mix(v[0]), mix(v[1])];
            return true;
        }
        7 => {
            // the inverse is the same step after a ^= 4 * (a ^ a rotated by two bytes)
            let v = (*r).v[rn];
            let pre = |a: u64| mix(a ^ xtime8(xtime8(a ^ ror32(a, 16))));
            (*r).v[rd] = [pre(v[0]), pre(v[1])];
            return true;
        }
        _ => return false,
    }
    (*r).v[rd] = words(out);
    true
}

fn w4(v: [u64; 2]) -> [u32; 4] {
    [v[0] as u32, (v[0] >> 32) as u32, v[1] as u32, (v[1] >> 32) as u32]
}

fn v4(w: [u32; 4]) -> [u64; 2] {
    [w[0] as u64 | (w[1] as u64) << 32, w[2] as u64 | (w[3] as u64) << 32]
}

fn choose(x: u32, y: u32, z: u32) -> u32 {
    ((y ^ z) & x) ^ z
}

fn majority(x: u32, y: u32, z: u32) -> u32 {
    (x & y) | ((x | y) & z)
}

fn sha256hash(mut x: [u32; 4], mut y: [u32; 4], w: [u32; 4], part1: bool) -> [u32; 4] {
    for e in 0..4 {
        let chs = choose(y[0], y[1], y[2]);
        let maj = majority(x[0], x[1], x[2]);
        let s1 = y[0].rotate_right(6) ^ y[0].rotate_right(11) ^ y[0].rotate_right(25);
        let s0 = x[0].rotate_right(2) ^ x[0].rotate_right(13) ^ x[0].rotate_right(22);
        let t = y[3].wrapping_add(s1).wrapping_add(chs).wrapping_add(w[e]);
        let x3 = t.wrapping_add(x[3]);
        let y3 = t.wrapping_add(s0).wrapping_add(maj);
        y = [x3, y[0], y[1], y[2]];
        x = [y3, x[0], x[1], x[2]];
    }
    if part1 {
        x
    } else {
        y
    }
}

/// SHA1C, SHA1P, SHA1M, SHA1SU0, SHA256H, SHA256H2, SHA256SU1
pub unsafe fn sha3(r: *mut Regs, insn: u32) -> bool {
    let (rd, rn, rm) = ((insn & 31) as usize, ((insn >> 5) & 31) as usize, ((insn >> 16) & 31) as usize);
    let (d, n, m) = (w4((*r).v[rd]), w4((*r).v[rn]), w4((*r).v[rm]));
    let op = (insn >> 12) & 7;
    let out = match op {
        0..=2 => {
            let (mut x, mut y) = (d, n[0]);
            for e in 0..4 {
                let t = match op {
                    0 => choose(x[1], x[2], x[3]),
                    1 => x[1] ^ x[2] ^ x[3],
                    _ => majority(x[1], x[2], x[3]),
                };
                let ny = y.wrapping_add(x[0].rotate_left(5)).wrapping_add(t).wrapping_add(m[e]);
                y = x[3];
                x = [ny, x[0], x[1].rotate_left(30), x[2]];
            }
            x
        }
        3 => [d[2] ^ d[0] ^ m[0], d[3] ^ d[1] ^ m[1], n[0] ^ d[2] ^ m[2], n[1] ^ d[3] ^ m[3]],
        4 => sha256hash(d, n, m, true),
        5 => sha256hash(n, d, m, false),
        6 => {
            let t0 = [n[1], n[2], n[3], m[0]];
            let f = |e: u32| e.rotate_right(17) ^ e.rotate_right(19) ^ (e >> 10);
            let r0 = f(m[2]).wrapping_add(d[0]).wrapping_add(t0[0]);
            let r1 = f(m[3]).wrapping_add(d[1]).wrapping_add(t0[1]);
            let r2 = f(r0).wrapping_add(d[2]).wrapping_add(t0[2]);
            let r3 = f(r1).wrapping_add(d[3]).wrapping_add(t0[3]);
            [r0, r1, r2, r3]
        }
        _ => return false,
    };
    (*r).v[rd] = v4(out);
    true
}

/// SHA1H, SHA1SU1, SHA256SU0
pub unsafe fn sha2(r: *mut Regs, insn: u32) -> bool {
    let (rd, rn) = ((insn & 31) as usize, ((insn >> 5) & 31) as usize);
    let (d, n) = (w4((*r).v[rd]), w4((*r).v[rn]));
    let out = match (insn >> 12) & 31 {
        0 => [n[0].rotate_left(30), 0, 0, 0],
        1 => {
            let t = [d[0] ^ n[1], d[1] ^ n[2], d[2] ^ n[3], d[3]];
            [t[0].rotate_left(1), t[1].rotate_left(1), t[2].rotate_left(1), t[3].rotate_left(1) ^ t[0].rotate_left(2)]
        }
        2 => {
            let t = [d[1], d[2], d[3], n[0]];
            let f = |e: u32| e.rotate_right(7) ^ e.rotate_right(18) ^ (e >> 3);
            [f(t[0]).wrapping_add(d[0]), f(t[1]).wrapping_add(d[1]), f(t[2]).wrapping_add(d[2]), f(t[3]).wrapping_add(d[3])]
        }
        _ => return false,
    };
    (*r).v[rd] = v4(out);
    true
}
