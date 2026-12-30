/* SPDX-License-Identifier: MIT OR GPL-2.0-only */
/*
 * The contract between the wasm kernel (arch/wasm of jkroepke/linux) and
 * the CPU of user mode: an emulator of AArch64 at EL0, written in Rust, in a
 * wasm module of its own. Both modules import the same linear memory.
 *
 * Memory: a physical address is an address of the linear memory. The CPU
 * module has its statics, tables and caches below A64_CPU_END and never
 * grows the memory. The kernel image and the RAM come after that, and behind
 * them, at the end of the memory, A64_CPU_TABLES bytes for the instructions
 * that the CPU decoded. The kernel does not see those: they are not part of
 * the RAM that the host tells it.
 *
 * Registers: the kernel owns one struct a64_regs per task and passes its
 * address to a64_run(). The CPU keeps no register of a task anywhere else
 * once a64_run() has returned, so a task switch and fork() copy nothing in
 * the CPU.
 *
 * Several CPUs (CONFIG_SMP): each one is a thread of the host with an instance
 * of the CPU and an instance of the kernel, and all of them have the same
 * memory, a shared one. The module of CPU n is linked for the 16 MiB from
 * n * A64_CPU_END, the kernel image comes behind the last one, and each CPU
 * has its own A64_CPU_TABLES. A function below is about the CPU of the
 * instance that is called, except for the flushes and a64_code_changed():
 * when they return, no CPU uses what they are about any more. For that they
 * wait for CPUs that are in a64_run(), so the caller may hold a lock, but not
 * one that a64_run() is called with.
 */
#ifndef A64_CPU_H
#define A64_CPU_H

#ifdef __KERNEL__
#include <linux/types.h>
#else
#include <stdint.h>
typedef uint32_t u32;
typedef uint64_t u64;
#endif

#define A64_ABI		1
#define A64_CPU_END	0x01000000	/* 16 MiB */
#define A64_CPU_TABLES	0x02000000	/* 32 MiB; a page of code that runs takes 8 KiB */

struct a64_regs {
	u64 x[31];		/*   0 */
	u64 sp;			/* 248 */
	u64 pc;			/* 256 */
	u64 pstate;		/* 264: NZCV in bits 31..28, the rest is 0 */
	/* up to here it is struct user_pt_regs of arm64 */
	u64 tpidr;		/* 272: TPIDR_EL0 */
	u32 fpcr;		/* 280 */
	u32 fpsr;		/* 284 */
	u64 v[32][2];		/* 288: Q0..Q31, the low half first */
} __attribute__((aligned(16)));	/* 800 bytes */

/*
 * Page tables: 4 KiB pages, 4 levels of 512 entries of 8 bytes, 48-bit
 * addresses. The format is ours. An address with other bits set in 55..48
 * faults; the top byte of an address is ignored (TBI, as on Linux): of a data
 * address, and of the target of BR, BLR and RET, where the pc gets none.
 *
 * Entry of an upper level: PRESENT and the address of the next table.
 * Entry of the last level: the bits below and the address of the page.
 * All valid entries are readable. The CPU sets ACCESSED on the first access and
 * DIRTY on the first write itself, like FEAT_HAFDBS; it never clears them.
 */
#define A64_PTE_PRESENT		(1ULL << 0)
#define A64_PTE_WRITE		(1ULL << 1)
#define A64_PTE_EXEC		(1ULL << 2)
#define A64_PTE_ACCESSED	(1ULL << 3)
#define A64_PTE_DIRTY		(1ULL << 4)
#define A64_PTE_HUGE		(1ULL << 5)	/* reserved: a 2 MiB leaf */
/* bits 6..11 and 48..63 belong to the kernel, the CPU ignores them */
#define A64_PTE_ADDR		0x0000fffffffff000ULL

/* what a64_run() returns */
enum a64_event {
	A64_EV_BUDGET = 0,	/* the budget is used up */
	A64_EV_PENDING = 1,	/* the kernel or the host set info->pending */
	A64_EV_SYSCALL = 2,	/* SVC; pc is after it */
	A64_EV_FAULT = 3,	/* info->addr, info->access; pc at the instruction */
	A64_EV_UNDEF = 4,	/* info->insn; pc at the instruction */
	A64_EV_BRK = 5,		/* info->insn; pc at the instruction */
	A64_EV_ALIGN = 6,	/* pc or an exclusive access; info->addr */
	A64_EV_STEP = 7,	/* one instruction ran (A64_RUN_STEP) */
};

enum a64_access { A64_READ = 0, A64_WRITE = 1, A64_EXEC = 2 };

/* at the address that a64_info() returns */
struct a64_info {
	u32 pending;		/*  0: written by the kernel and the host; the CPU
				 *  looks at it at least at every jump back */
	u32 access;		/*  4: enum a64_access */
	u64 addr;		/*  8 */
	u32 insn;		/* 16 */
	u32 hwcap2;		/* 20: AT_HWCAP2 of what is implemented */
	u64 hwcap;		/* 24: AT_HWCAP of what is implemented */
	u64 icount;		/* 32: instructions run, for the clock and statistics */
};

/*
 * Exports of the CPU. Pointers and physical addresses are i32, virtual
 * addresses i64.
 *
 *   void a64_tables(i32 at)
 *            From the host, before the kernel starts: the address of
 *            A64_CPU_TABLES bytes of zeroes that nobody else uses.
 *   void a64_shared(i32 at)
 *            The same for A64_CPU_TABLES bytes that all CPUs share, for the
 *            code that they compiled. Only a module for several CPUs has it,
 *            and with one CPU nobody needs to call it.
 *   i32  a64_init(void)          A64_ABI; before anything else
 *   i32  a64_info(void)          struct a64_info *
 *   i32  a64_run(i32 regs, i32 budget, i32 flags)
 *            enum a64_event. Runs about budget instructions at most (a block
 *            may overrun it). Starts with an open exclusive monitor, like ERET.
 *            A fault leaves the registers as they were before the
 *            instruction, also for pairs and writeback.
 *   void a64_set_space(i32 pgd, i32 asid)
 *            The page tables of the next run. Translations are cached per
 *            asid (0..65535), so a switch flushes nothing.
 *   void a64_flush_all(void)
 *   void a64_flush_asid(i32 asid)
 *   void a64_flush_range(i32 asid, i64 start, i64 end)
 *            After an entry changed in any way but for a new entry where none
 *            was present, or more rights: the CPU walks the tables again
 *            before it reports a fault.
 *   void a64_code_changed(i32 start, i32 end)
 *            The kernel wrote code to physical memory. Decoded and compiled
 *            code is cached by physical page and shared by all address spaces.
 *            The kernel calls it where arm64 cleans the caches: when a page
 *            that is not marked clean (PG_arch_1) gets mapped executable.
 *            IC IVAU of user code does the same in the CPU.
 *
 * Imports of the CPU (module "cpu", besides env.memory):
 *
 *   f64  now(void)               milliseconds, for CNTVCT_EL0 (1 GHz)
 *   i32  jit(i32 code, i32 len, i32 slot)
 *            Makes a module of the bytes and puts its export "f" into the
 *            table of the CPU at slot, at once; 0 if it failed. The module
 *            imports "env" "memory", "env" "table" and "env" "modules". The
 *            table is the export __indirect_function_table of the CPU; the
 *            slots are 4096 and up, so the host grows the table first when it
 *            is too short (table.grow). The modules are a table of 4096
 *            functions of the type of "f", which goes there too, at
 *            slot - 4096. a64_init() calls jit() with two modules that need
 *            relaxed SIMD and tail calls and may fail to compile: return 0
 *            then. Bit 1 of the answer, beside bit 0: the modules must make
 *            no tail calls. host/jit.ts is all of this.
 *            code 0: the module that came with the last answer of ready().
 *
 * Another thread can compile the pages that get hot (not for several CPUs;
 * host/ahead.ts). It has an instance of the CPU with a memory of its own,
 * and these exports are all that it calls there:
 *
 *   i32  a64_source(void)        once: where the host puts a page
 *   i32  a64_compile(void)       struct a64_made *, for the page there
 *
 * On the thread of the CPU:
 *
 *   void a64_ahead(i32 there)    export: 1, there is such a thread; 0, it is gone
 *   void ahead(i32 page, i32 len)
 *            import: bytes for a64_source() of the other thread (struct Source
 *            of src/jit.rs)
 *   i32  ready(i32 at)
 *            import: 1, it wrote the next answer (struct Answer of
 *            src/ahead.rs, which begins with struct a64_made) to at;
 *            0, there is none; 2, there should be one after a turn of the
 *            event loop
 *   void turn(void)              import: suspends the kernel for such a turn
 *   i32  known(i32 hash)
 *            import: has the other thread a module of a page with this number
 *            (Source.hash), which it made for any machine? 0: of any page?
 */
struct a64_made {
	u32 id, slot;		/*  0: of the page */
	u32 code, len;		/*  8: the module, in the memory of the other thread. len 0: the
				 *  page has none, also for a module that failed to compile */
	u32 fp, map, inlined;
	u32 starts[32];		/* 28: a bit for each instruction with an entry */
};				/* 156 bytes */

#define A64_RUN_STEP	1	/* flags: one instruction, for ptrace */

#endif
