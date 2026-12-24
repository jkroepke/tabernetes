// SPDX-License-Identifier: MIT
// Makes the modules of hop.mjs (needs wat2wasm of wabt): "pages" that jump to each other
// like JIT modules do, to see what a jump costs in the engine.  node hop-gen.mjs && node hop.mjs
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const XTLBP = 64, XTLB = 0x10000, META = 0x20000, OPS = 0x30000, PEND = 72, BAIL = 76, SLOT_BASE = 16;
// the checks of the chain; leaves (npc, H) in locals
const head = `
    (local $pbase i64) (local $npc i64) (local $e i32) (local $h i32) (local $i0 i32)
    (local.set $pbase (i64.and (i64.load offset=256 (local.get $r)) (i64.const -4096)))
    ;; the "code" of the page: x1 += 1, x2 = x1 + x0
    (i64.store offset=8 (local.get $r) (i64.add (i64.load offset=8 (local.get $r)) (i64.const 1)))
    (i64.store offset=16 (local.get $r) (i64.add (i64.load offset=8 (local.get $r)) (i64.load (local.get $r))))
    (local.set $npc (i64.xor (local.get $pbase) (i64.const 0x1000)))
    (local.set $left (i32.sub (local.get $left) (i32.const 3)))
    (i64.store offset=256 (local.get $r) (local.get $npc))`;
const guard1 = `(i32.and (i32.and (i32.eqz (i32.load (i32.const ${BAIL}))) (i32.gt_s (local.get $left) (i32.const 0))) (i32.eqz (i32.load (i32.const ${PEND}))))`;
const entry = `(local.tee $e (i32.add (i32.load (i32.const ${XTLBP})) (i32.shl (i32.and (i32.wrap_i64 (i64.shr_u (local.get $npc) (i64.const 12))) (i32.const 1023)) (i32.const 5))))`;
const chainToday = (call) => `
    (if ${guard1} (then
      (if (i32.and (i64.eq (i64.load offset=16 ${entry}) (i64.shr_u (local.get $npc) (i64.const 12))) (i32.eqz (i32.and (i32.wrap_i64 (local.get $npc)) (i32.const 3)))) (then
        (if (local.tee $h (i32.load offset=28 (local.get $e))) (then
          (if (i32.eq (i32.load (local.tee $i0 (i32.add (i32.shl (local.get $h) (i32.const 4)) (i32.const ${META - 16}))))
                      (i32.add (i32.add (i32.and (i32.wrap_i64 (local.get $npc)) (i32.const -4096)) (i32.load offset=24 (local.get $e))) (i32.const 1))) (then
            (if (i32.eq (i32.load16_u offset=${OPS - 2048} (i32.add (i32.shr_u (i32.and (i32.wrap_i64 (local.get $npc)) (i32.const 0xffc)) (i32.const 1)) (i32.shl (local.get $h) (i32.const 11)))) (i32.const 7)) (then
              ${call}))))))))))
    (local.get $left)`;
const indirect = `(return_call_indirect (type $t) (local.get $r) (i32.shr_u (i32.and (i32.wrap_i64 (local.get $npc)) (i32.const 0xffc)) (i32.const 2)) (local.get $left) (i32.add (local.get $h) (i32.const ${SLOT_BASE - 1})))`;
// the guard as a predicted branch: the entry of the code TLB still names the slot that was compiled against
const chainDirect = (other, slot, pcparam) => `
    (if ${guard1} (then
      (if (i32.and (i64.eq (i64.load offset=16 ${entry}) (i64.shr_u (local.get $npc) (i64.const 12)))
                   (i32.eq (i32.load offset=28 (local.get $e)) (i32.const ${slot}))) (then
        (if (i32.eq (i32.load (i32.const ${META - 16 + slot * 16})) (i32.add (i32.add (i32.and (i32.wrap_i64 (local.get $npc)) (i32.const -4096)) (i32.load offset=24 (local.get $e))) (i32.const 1))) (then
          (if (i32.eq (i32.load16_u (i32.const ${OPS - 2048 + slot * 2048})) (i32.const 7)) (then
            (return_call ${other} (local.get $r) (i32.const 0) (local.get $left))))))))))
    (local.get $left)`;
const chainPred = (pred, call) => `
    (if ${guard1} (then
      (if (i32.and (i64.eq (i64.load offset=16 ${entry}) (i64.shr_u (local.get $npc) (i64.const 12))) (i32.eqz (i32.and (i32.wrap_i64 (local.get $npc)) (i32.const 3)))) (then
        (if (i32.eq (local.tee $h (i32.load offset=28 (local.get $e))) ${pred}) (then
          (if (i32.eq (i32.load (local.tee $i0 (i32.add (i32.shl (local.get $h) (i32.const 4)) (i32.const ${META - 16}))))
                      (i32.add (i32.add (i32.and (i32.wrap_i64 (local.get $npc)) (i32.const -4096)) (i32.load offset=24 (local.get $e))) (i32.const 1))) (then
            (if (i32.eq (i32.load16_u offset=${OPS - 2048} (i32.add (i32.shr_u (i32.and (i32.wrap_i64 (local.get $npc)) (i32.const 0xffc)) (i32.const 1)) (i32.shl (local.get $h) (i32.const 11)))) (i32.const 7)) (then
              ${call}))))))))))
    (local.get $left)`;
const callP = (p) => `(return_call_indirect (type $t) (local.get $r) (i32.shr_u (i32.and (i32.wrap_i64 (local.get $npc)) (i32.const 0xffc)) (i32.const 2)) (local.get $left) (i32.add ${p} (i32.const ${SLOT_BASE - 1})))`;
const mod = (body) => `(module (import "env" "memory" (memory 1)) (import "env" "table" (table 0 funcref)) (type $t (func (param i32 i32 i32) (result i32)))\n${body})`;
const fn = (name, exp, body) => `(func ${name} ${exp ? `(export "${exp}")` : ""} (type $t) (param $r i32) (param $idx i32) (param $left i32) (result i32) ${body})`;
const out = {
  // one module per page (two instances of different bytes)
  sepA: mod(fn("$f", "f", head + chainToday(indirect))),
  sepB: mod(fn("$f", "f", head.replace("(i64.const 1)))", "(i64.const 1)))\n(nop)") + chainToday(indirect))),
  constA: mod(fn("$f", "f", head + chainPred("(i32.const 2)", callP("(i32.const 2)")))),
  constB: mod(fn("$f", "f", head + chainPred("(i32.const 1)", callP("(i32.const 1)")))),
  cellA: mod(fn("$f", "f", head + chainPred("(i32.load (i32.const 128))", callP("(i32.load (i32.const 128))")))),
  cellB: mod(fn("$f", "f", head + chainPred("(i32.load (i32.const 132))", callP("(i32.load (i32.const 132))")))),
  // A calls B and B returns (a call and a return of the guest)
  crA: mod(fn("$f", "f", `(local $pbase i64)
    (local.set $pbase (i64.and (i64.load offset=256 (local.get $r)) (i64.const -4096)))
    (loop $top
      (i64.store offset=8 (local.get $r) (i64.add (i64.load offset=8 (local.get $r)) (i64.const 1)))
      (local.set $left (i32.sub (local.get $left) (i32.const 3)))
      (i64.store offset=240 (local.get $r) (i64.add (local.get $pbase) (i64.const 8)))
      (i64.store offset=256 (local.get $r) (i64.xor (local.get $pbase) (i64.const 0x1000)))
      (local.set $left (call_indirect (type $t) (local.get $r) (i32.const 0) (local.get $left) (i32.const ${SLOT_BASE + 1})))
      (br_if $top (i32.and (i32.and ${guard1} (i64.eq (i64.load offset=256 (local.get $r)) (i64.add (local.get $pbase) (i64.const 8))))
         (i64.eq (i64.shr_u (local.get $pbase) (i64.const 12)) (i64.load offset=16 (i32.add (i32.load (i32.const ${XTLBP})) (i32.shl (i32.and (i32.wrap_i64 (i64.shr_u (local.get $pbase) (i64.const 12))) (i32.const 1023)) (i32.const 5))))))))
    (local.get $left)`)),
  crB: mod(fn("$f", "f", `
    (i64.store offset=16 (local.get $r) (i64.add (i64.load offset=8 (local.get $r)) (i64.load (local.get $r))))
    (i64.store offset=256 (local.get $r) (i64.load offset=240 (local.get $r)))
    (i32.sub (local.get $left) (i32.const 3))`)),
  // both pages in one module, still through the table
  oneInd: mod(fn("$a", "a", head + chainToday(indirect)) + fn("$b", "b", head + chainToday(indirect))),
  // both pages in one module, a direct tail call behind the guard
  oneDir: mod(fn("$a", "a", head + chainDirect("$b", 2)) + fn("$b", "b", head + chainDirect("$a", 1))),
  // both pages in one function
  oneFn: mod(fn("$a", "a", `
    (local $pbase i64) (local $npc i64) (local $e i32)
    (local.set $npc (i64.load offset=256 (local.get $r)))
    (loop $top
      (local.set $pbase (i64.and (local.get $npc) (i64.const -4096)))
      (i64.store offset=8 (local.get $r) (i64.add (i64.load offset=8 (local.get $r)) (i64.const 1)))
      (i64.store offset=16 (local.get $r) (i64.add (i64.load offset=8 (local.get $r)) (i64.load (local.get $r))))
      (local.set $npc (i64.xor (local.get $pbase) (i64.const 0x1000)))
      (local.set $left (i32.sub (local.get $left) (i32.const 3)))
      (if ${guard1} (then
        (if (i32.and (i64.eq (i64.load offset=16 ${entry}) (i64.shr_u (local.get $npc) (i64.const 12)))
                   (i32.eq (i32.load offset=28 (local.get $e)) (i32.add (i32.const 1) (i32.and (i32.wrap_i64 (i64.shr_u (local.get $npc) (i64.const 12))) (i32.const 1))))) (then
          (if (i32.eq (i32.load16_u (i32.const ${OPS - 2048 + 2048})) (i32.const 7)) (then (br $top))))))))
    (i64.store offset=256 (local.get $r) (local.get $npc))
    (local.get $left)`)),
};
for (const [k, v] of Object.entries(out)) { fs.writeFileSync(k + ".wat", v); execFileSync("wat2wasm", ["--enable-tail-call", k + ".wat", "-o", k + ".wasm"]); }
