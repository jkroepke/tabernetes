// SPDX-License-Identifier: MIT
//! AES, SHA-1, SHA-256 and the polynomial multiplication of 64 bits.

use crate::Regs;

pub unsafe fn init() {
    crate::interp::init_crc();
}

pub fn pmull64(a: u64, b: u64) -> [u64; 2] {
    let (mut lo, mut hi) = (0u64, 0u64);
    for k in 0..64 {
        if (b >> k) & 1 != 0 {
            lo ^= a << k;
            if k != 0 {
                hi ^= a >> (64 - k);
            }
        }
    }
    [lo, hi]
}

pub unsafe fn aes(_r: *mut Regs, _insn: u32) -> bool {
    false
}
pub unsafe fn sha3(_r: *mut Regs, _insn: u32) -> bool {
    false
}
pub unsafe fn sha2(_r: *mut Regs, _insn: u32) -> bool {
    false
}
