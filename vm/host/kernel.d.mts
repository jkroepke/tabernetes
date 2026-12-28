/**
 * @param {object} o
 * @param {BufferSource | WebAssembly.Module} [o.cpu] the CPU of user mode; without it the kernel boots, but no user code runs
 * @param {BufferSource | WebAssembly.Module} o.vmlinux vmlinux.wasm
 * @param {number} o.memory bytes of RAM (the linear memory from 0; the CPU and the kernel image are in it)
 * @param {number} [o.reserve] bytes up to which the RAM can grow (the sysctl vm.ram_limit of the
 *   kernel); at least o.memory, its default. The browser backs only what the kernel writes, and
 *   the kernel takes RAM only when it needs it.
 * @param {string} o.cmdline
 * @param {Uint8Array} [o.initrd] cpio
 * @param {(bytes: Uint8Array, fd: number) => void} o.write console output
 * @param {boolean} [o.jit]
 * @param {number} [o.jitThreshold] how many instructions of a page the interpreter runs until it is compiled
 * @param {[number, number][]} [o.jitConfig] calls of a64_jit_config (to measure)
 * @param {MessagePort | Worker} [o.compiler] the way to another thread that compiles the hot pages of
 *   the programs (compileFor of ahead.mjs); not with several CPUs
 * @param {(snapshot: object) => void} [o.onSnapshot] gets the memory when PID 1 asks for a snapshot
 *   (system call 244); that kernel ends then (done resolves with "snapshot")
 * @param {object} [o.snapshot] start from it instead of a boot: the system call returns 1.
 *   It fits the vmlinux and the memory size that made it; cmdline and initrd are in it.
 * @param {object} [o.smp] for a kernel with CONFIG_SMP (../smp.mjs): its memory is a shared one, and
 *   o.cpu is the module of its file
 * @param {number} o.smp.cpus how many CPUs the machine has. With more than one, the page (or its frame)
 *   must be cross-origin isolated, and an Arm computer must have the atomic instructions of Armv8.1
 * @param {() => Worker} o.smp.worker makes a worker that runs kernelworker.mjs
 * @param {Array<Function>} [o.devices] each is called with {memory, raise(irq), defer(fn)} and
 *   returns the imports of its driver (module "host"); see tabfs.mjs, net.mjs, podline.mjs. defer:
 *   fn runs when the kernel gives the thread away next, at the latest a moment later
 */
export declare function boot(o: {
    cpu?: BufferSource | WebAssembly.Module;
    vmlinux: BufferSource | WebAssembly.Module;
    memory: number;
    reserve?: number;
    cmdline: string;
    initrd?: Uint8Array;
    write: (bytes: Uint8Array, fd: number) => void;
    jit?: boolean;
    jitThreshold?: number;
    jitConfig?: [number, number][];
    compiler?: MessagePort | Worker;
    onSnapshot?: (snapshot: object) => void;
    snapshot?: object;
    smp?: {
        cpus: number;
        worker: () => Worker;
    };
    devices?: Array<Function>;
}): Promise<{
    done: Promise<any>;
    stats: {
        switches: number;
        tasks: number;
        idles: number;
        yields: number;
        modules: number;
        moduleBytes: number;
    };
    memory: WebAssembly.Memory;
    cpu: WebAssembly.Exports;
    kernel: WebAssembly.Exports;
    /** the calls of the host that this kernel knows */
    imports: Set<string>;
    /**
     * Stops the kernel for good, between two instructions of nobody: every task stays where it
     * waits or gives the CPU away next (at the latest after 5 ms of user code), and the memory
     * goes with the last reference to this object.
     */
    halt(): void;
    /** console input */
    input(bytes: any): void;
    /** each CPU of o.smp: millions of instructions, the ones of them in compiled code, the modules
     * that it made and their bytes, the ones that it took from another CPU, how often it waited
     * for a flush of another CPU, and the turns of that loop (Ctl in cpu/src/smp.rs), and how often it slept */
    cpuStats(): {
        cpu: number;
        minstr: number;
        compiled: number;
        modules: number;
        moduleBytes: number;
        taken: number;
        waits: number;
        spins: number;
        idles: number;
    }[];
    /**
     * ms that the threads of all CPUs worked since the start. The kernel does not know it: it counts what
     * runs at its tick, and takes the short waits, in which the thread turns the event loop, for sleep.
     */
    busy(): number;
    /** instructions of user code that ran */
    readonly icount: number;
}>;
