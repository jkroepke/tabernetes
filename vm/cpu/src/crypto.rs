// SPDX-License-Identifier: MIT
//! AES, SHA-1, SHA-2 and the polynomial multiplication of 64 bits.

pub use crate::layout::TABLES_AT;
use crate::Regs;
use core::arch::wasm32::*;

pub unsafe fn init() {
    crate::interp::init_crc();
    *(TABLES_AT as *mut [[u8; 16]; N_TABLES]) = TABLES;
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

// The S-box without a table of 256 entries, for processors with a byte shuffle: the idea is from
// Mike Hamburg, "Accelerating AES with Vector Permute Instructions" (2009). A byte is k + i * z,
// where k and i are nibbles, elements of the subfield GF(2^4), and z^2 = a * z + a. With j = i + k,
//
//   io = 1 / (1/i + a/k) + j,  jo = 1 / (1/j + a/k) + i
//
// the inverse of the byte is a sum of a function of io and one of jo. Every step is a table of 16
// entries. 1/0 is 0x80, which selects a 0 in the next one, and that makes the cases with a 0 right.
/// 0x0f, 0x63 and 0x1b in every byte; the four bits of a nibble in the other order (`T_REV4`: in the high half)
pub const T_LOW: usize = 0;
pub const T_63: usize = 1;
pub const T_1B: usize = 2;
pub const T_REV: usize = 3;
/// 1/x and a/x
pub const T_INV: usize = 4;
pub const T_AK: usize = 5;
/// For the S-box: a byte to k and i (a table for its low and one for its high nibble), then the
/// tables of io and jo for the result (still to be xored with 0x63), and for twice the result
pub const T_ENC: usize = 6;
/// for the inverse S-box: the same, the result and 14, 11, 13 and 9 times the result
pub const T_DEC: usize = 12;
/// For a state that stays in the form k + i * z from round to round (`jit_crypto.rs`): the tables of io and
/// jo for the result and for twice the result in that form, a key to it (its low nibbles, the other table is
/// the one of the S-box), and the way back (with the 0x63)
pub const T_ENC_KEEP: usize = 24;
pub const T_ENC_KEY: usize = 28;
pub const T_ENC_BACK: usize = 29;
/// The same for the inverse S-box: 14, 11, 13 and 9 times the result (its tables for a key are the ones of a byte)
pub const T_DEC_KEEP: usize = 31;
pub const T_DEC_BACK: usize = 39;
/// ShiftRows, the same and each column rotated by one and by three bytes, only rotated by one, and the
/// inverse of ShiftRows. An engine makes ten instructions of Arm for the constant of a byte shuffle.
pub const T_SHIFT: usize = 41;
pub const T_SHIFT1: usize = 42;
pub const T_SHIFT3: usize = 43;
pub const T_ROR1: usize = 44;
pub const T_UNSHIFT: usize = 45;
pub const T_REV4: usize = 46;
/// every fourth bit
pub const T_FOURTH: usize = 47;
pub const N_TABLES: usize = 48;
const TABLES: [[u8; 16]; N_TABLES] = tables();

const fn tables() -> [[u8; 16]; N_TABLES] {
    let mut t = [[0u8; 16]; N_TABLES];
    // the elements of the subfield are 0 and the powers of 3^17
    let (mut w, mut n) = (1u8, 0);
    while n < 17 {
        w = gmul(w, 3);
        n += 1;
    }
    let w2 = gmul(w, w);
    let basis = [1, w, w2, gmul(w2, w)];
    let mut sub = [0u8; 16];
    let mut nib = [0xffu8; 256];
    n = 0;
    while n < 16 {
        let mut b = 0;
        while b < 4 {
            if n >> b & 1 != 0 {
                sub[n] ^= basis[b];
            }
            b += 1;
        }
        nib[sub[n] as usize] = n as u8;
        n += 1;
    }
    // the first a that has a z outside of the subfield
    let (mut a, mut z) = (1, 0);
    'find: while a < 16 {
        z = 0;
        while z < 256 {
            if nib[z] == 0xff && gmul(z as u8, z as u8) == gmul(sub[a], z as u8) ^ sub[a] {
                break 'find;
            }
            z += 1;
        }
        a += 1;
    }
    let (a, z) = (sub[a], z as u8);
    // a byte to k | i << 4
    let mut split = [0u8; 256];
    n = 0;
    while n < 256 {
        split[(sub[n & 15] ^ gmul(sub[n >> 4], z)) as usize] = n as u8;
        n += 1;
    }
    let inv = inverses();
    let ia = inv[a as usize];
    n = 0;
    while n < 16 {
        t[T_LOW][n] = 0x0f;
        t[T_63][n] = 0x63;
        t[T_1B][n] = 0x1b;
        t[T_FOURTH][n] = 0x11;
        t[T_REV][n] = (n as u8).reverse_bits() >> 4;
        t[T_REV4][n] = (n as u8).reverse_bits();
        // row r of column c comes from column c + r (ShiftRows) or c - r
        t[T_SHIFT][n] = (n as u8 * 5) & 15;
        t[T_UNSHIFT][n] = (n as u8 * 13) & 15;
        let next = n as u8 & 12 | (n as u8 + 1) & 3;
        let last = n as u8 & 12 | (n as u8 + 3) & 3;
        t[T_ROR1][n] = next;
        t[T_SHIFT1][n] = (next * 5) & 15;
        t[T_SHIFT3][n] = (last * 5) & 15;
        let x = inv[sub[n] as usize];
        t[T_INV][n] = if n == 0 { 0x80 } else { nib[x as usize] };
        t[T_AK][n] = if n == 0 { 0x80 } else { nib[gmul(a, x) as usize] };
        t[T_ENC][n] = split[n];
        t[T_ENC + 1][n] = split[n << 4];
        t[T_DEC][n] = split[unaffine(n as u8 ^ 0x63) as usize];
        t[T_DEC + 1][n] = split[unaffine((n as u8) << 4) as usize];
        // The constants of both sides are in the key. A state for the S-box is the byte xor 0x63, one for the
        // inverse S-box is unaffine(the byte), so that the results of the tables above need no constant.
        t[T_ENC_KEY][n] = split[n ^ 0x63];
        let (low, high) = (sub[n], gmul(sub[n], z));
        t[T_ENC_BACK][n] = low ^ 0x63;
        t[T_ENC_BACK + 1][n] = high;
        t[T_DEC_BACK][n] = affine(low);
        t[T_DEC_BACK + 1][n] = affine(high);
        // With u = 1/io, v = 1/jo and the norm N of the byte: k/N = (u + v)/a, i/N = (u + k/N)/a,
        // and the inverse is (k + a*i)/N + z * i/N = u + z * i/N
        let u = gmul(x, 1 ^ gmul(z, gmul(ia, 1 ^ ia)));
        let v = gmul(x, gmul(z, gmul(ia, ia)));
        let mut p = 0;
        while p < 2 {
            let y = if p == 0 { u } else { v };
            t[T_ENC + 2 + p][n] = affine(y);
            t[T_ENC + 4 + p][n] = gmul(affine(y), 2);
            t[T_DEC + 2 + p][n] = y;
            t[T_DEC + 4 + p][n] = gmul(y, 14);
            t[T_DEC + 6 + p][n] = gmul(y, 11);
            t[T_DEC + 8 + p][n] = gmul(y, 13);
            t[T_DEC + 10 + p][n] = gmul(y, 9);
            t[T_ENC_KEEP + p][n] = split[affine(y) as usize];
            t[T_ENC_KEEP + 2 + p][n] = split[gmul(affine(y), 2) as usize];
            let mut c = 0;
            while c < 4 {
                t[T_DEC_KEEP + 2 * c + p][n] = split[unaffine(gmul(y, [14, 11, 13, 9][c])) as usize];
                c += 1;
            }
            p += 1;
        }
        n += 1;
    }
    t
}

/// 1/x in the field of AES, 0 for 0
const fn inverses() -> [u8; 256] {
    let mut inv = [0u8; 256];
    // 3 and its inverse make all elements
    let (mut x, mut y, mut n) = (1u8, 1u8, 0);
    while n < 255 {
        inv[x as usize] = y;
        x = gmul(x, 3);
        y = gmul(y, 0xf6);
        n += 1;
    }
    inv
}

/// the linear part of the S-box and its inverse
const fn affine(y: u8) -> u8 {
    y ^ y.rotate_left(1) ^ y.rotate_left(2) ^ y.rotate_left(3) ^ y.rotate_left(4)
}
const fn unaffine(y: u8) -> u8 {
    y.rotate_left(1) ^ y.rotate_left(3) ^ y.rotate_left(6)
}

/// The S-box of 16 bytes, or its inverse, with the tables above
unsafe fn sub_bytes(x: v128, dec: bool) -> v128 {
    let table = |n: usize| v128_load((TABLES_AT as usize + 16 * n) as *const v128);
    let look = |n: usize, i: v128| u8x16_swizzle(table(n), i);
    let nibbles = |x: v128| (v128_and(x, table(T_LOW)), u8x16_shr(x, 4));
    let t = if dec { T_DEC } else { T_ENC };
    let (lo, hi) = nibbles(x);
    let (k, i) = nibbles(v128_xor(look(t, lo), look(t + 1, hi)));
    let j = v128_xor(k, i);
    let ak = look(T_AK, k);
    let io = v128_xor(look(T_INV, v128_xor(look(T_INV, i), ak)), j);
    let jo = v128_xor(look(T_INV, v128_xor(look(T_INV, j), ak)), i);
    let r = v128_xor(look(t + 2, io), look(t + 3, jo));
    if dec { r } else { v128_xor(r, table(T_63)) }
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
    let v = (*r).v[rn];
    let op = (insn >> 12) & 31;
    match op {
        4 | 5 => {
            let d = &raw mut (*r).v[rd] as *mut v128;
            let x = v128_xor(v128_load(d), u64x2(v[0], v[1]));
            // ShiftRows
            let x = if op == 4 {
                i8x16_shuffle::<0, 5, 10, 15, 4, 9, 14, 3, 8, 13, 2, 7, 12, 1, 6, 11>(x, x)
            } else {
                i8x16_shuffle::<0, 13, 10, 7, 4, 1, 14, 11, 8, 5, 2, 15, 12, 9, 6, 3>(x, x)
            };
            v128_store(d, sub_bytes(x, op == 5));
        }
        6 => (*r).v[rd] = [mix(v[0]), mix(v[1])],
        7 => {
            // the inverse is the same step after a ^= 4 * (a ^ a rotated by two bytes)
            let pre = |a: u64| mix(a ^ xtime8(xtime8(a ^ ror32(a, 16))));
            (*r).v[rd] = [pre(v[0]), pre(v[1])];
        }
        _ => return false,
    }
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

/// SHA512SU0, SHA512H, SHA512H2, SHA512SU1
pub unsafe fn sha512(r: *mut Regs, insn: u32) -> bool {
    let (rd, rn, rm) = ((insn & 31) as usize, ((insn >> 5) & 31) as usize, ((insn >> 16) & 31) as usize);
    let (d, n, m) = ((*r).v[rd], (*r).v[rn], (*r).v[rm]);
    let sum3 = |a: u64, b: u64, c: u64| a.wrapping_add(b).wrapping_add(c);
    let choose = |x: u64, y: u64, z: u64| ((y ^ z) & x) ^ z;
    let majority = |x: u64, y: u64, z: u64| (x & y) | ((x | y) & z);
    let out = if insn & 0xffff_fc00 == 0xcec0_8000 {
        let f = |e: u64| e.rotate_right(1) ^ e.rotate_right(8) ^ (e >> 7);
        [d[0].wrapping_add(f(d[1])), d[1].wrapping_add(f(n[0]))]
    } else {
        match insn & 0xffe0_fc00 {
            0xce60_8000 => {
                let f = |e: u64| e.rotate_right(14) ^ e.rotate_right(18) ^ e.rotate_right(41);
                let hi = sum3(choose(m[1], n[0], n[1]), f(m[1]), d[1]);
                let t = hi.wrapping_add(m[0]);
                [sum3(choose(t, m[1], n[0]), f(t), d[0]), hi]
            }
            0xce60_8400 => {
                let f = |e: u64| e.rotate_right(28) ^ e.rotate_right(34) ^ e.rotate_right(39);
                let hi = sum3(majority(n[0], m[1], m[0]), f(m[0]), d[1]);
                [sum3(majority(hi, m[0], m[1]), f(hi), d[0]), hi]
            }
            0xce60_8800 => {
                let f = |e: u64| e.rotate_right(19) ^ e.rotate_right(61) ^ (e >> 6);
                [sum3(d[0], f(n[0]), m[0]), sum3(d[1], f(n[1]), m[1])]
            }
            _ => return false,
        }
    };
    (*r).v[rd] = out;
    true
}
