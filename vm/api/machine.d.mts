declare class Container {
    #private;
    machine: any;
    index: any;
    options: any;
    root: string;
    layers: number;
    ran: boolean;
    error: string;
    /** @type {{uid: number, gid: number, groups: number[]} | undefined} */
    identity: {
        uid: number;
        gid: number;
        groups: number[];
    } | undefined;
    /** @type {{message: string, code: number, started: boolean} | null} */
    waiting: {
        message: string;
        code: number;
        started: boolean;
    } | null;
    constructor(machine: any, index: any, options: any);
    get streams(): boolean;
    config(): {
        args: any[];
        env: any[];
        cwd: any;
        user: any;
        name: any;
        root: string;
        console: boolean;
        stream: boolean;
        stdin: boolean;
        stdinOnce: boolean;
        tty: boolean;
        target: any;
        groups: any;
        caps: any;
        strictGroups: boolean;
        noNewPrivs: boolean;
        readOnly: boolean;
        terminationLog: any;
        mounts: any;
    };
    /**
     * Starts the container, or starts it again after it exited; its files stay. With onOutput, what
     * happens comes to the callbacks and this returns nothing. Without, it resolves with the main
     * process (session.mjs), whose output waits for the reader.
     * @param {object} [o]
     * @param {boolean} [o.clean] with onOutput: again with the files of its image, as Kubernetes does
     *   it. Only the volumes keep what it wrote.
     */
    start({ clean }?: {
        clean?: boolean;
    }): any;
    /** Runs one more program in the container: {tty, stdin}, both may be left out. */
    exec(cmd: any, { tty, stdin }?: {
        stdin?: boolean | undefined;
        tty?: boolean | undefined;
    }): Promise<import("./session.mjs").Process>;
    /** @param {number} signal */
    kill(signal: number): void;
}
export declare class Machine {
    #private;
    options: {
        modules: {
            kernel: WebAssembly.Module | BufferSource;
            cpu: WebAssembly.Module | BufferSource;
            init: Uint8Array;
        };
        memory?: number;
        reserve?: number;
        cpus?: number;
        spawnCPU?: () => Worker;
        spawnCompiler?: () => object;
        jitThreshold?: number;
        release?: string;
        product?: string;
        onConsole?: (bytes: Uint8Array) => void;
        onFail?: (message: string) => void;
        onVolumeError?: (volume: string, error: Error) => void;
    };
    memory: number;
    reserve: number;
    room: number;
    vm: {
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
        imports: Set<string>;
        halt(): void;
        input(bytes: any): void;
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
        busy(): number;
        readonly icount: number;
    } | null;
    compiler: object | undefined;
    state: string;
    containers: any[];
    volumes: Map<any, any>;
    onConsole: (bytes: Uint8Array) => void;
    onFail: (message: string) => void;
    mounts: any[];
    stores: Map<any, any>;
    pageStores: any[];
    tabfs: {
        ({ memory, raise }: {
            memory: any;
            raise: any;
        }): {
            tabfs_index(id: any, layer: any, buf: any, len: any): any;
            tabfs_read(blob: any, lo: any, hi: any, segs: any, n: any, token: any): number;
            tabfs_done(statusPtr: any): any;
            tabfs_put(id: any, ino: any, pages: any, n: any): number;
            tabfs_get(id: any, ino: any, pages: any, n: any): number;
            tabfs_cut(id: any, ino: any, from: any, blob: any, lo: any, hi: any): number;
            tabfs_store(ino: any, pgoff: any, page: any): void;
            tabfs_stores(ino: any, pages: any, n: any): number;
            tabfs_load(ino: any, pgoff: any, page: any): 0 | 1;
            tabfs_drop(ino: any, from: any): void;
            tabfs_export_part(id: any, buf: any, len: any, n: any): number;
            tabfs_export(id: any, buf: any, len: any, n: any): number;
            tabfs_export_fail(id: any, err: any): void;
        };
        store: Map<any, any>;
        changed: Set<any>;
        mountStores: boolean;
        file: (e: {
            ino: number;
            blob: number;
            offset: number;
            backed: number;
            size: number;
        }) => Promise<Uint8Array>;
    };
    /** the other end of the network card (../host/tcpip.mjs), with hooks for connections and DNS */
    network: import("../host/tcpip.mjs").Network;
    line: {
        (ctx: any): {
            pod_read(ptr: any, len: any): number;
            pod_write(ptr: any, len: any): any;
        };
        sendBytes: (bytes: any) => void;
        send: (text: any) => void;
    };
    devices: ({
        ({ memory, raise }: {
            memory: any;
            raise: any;
        }): {
            tabfs_index(id: any, layer: any, buf: any, len: any): any;
            tabfs_read(blob: any, lo: any, hi: any, segs: any, n: any, token: any): number;
            tabfs_done(statusPtr: any): any;
            tabfs_put(id: any, ino: any, pages: any, n: any): number;
            tabfs_get(id: any, ino: any, pages: any, n: any): number;
            tabfs_cut(id: any, ino: any, from: any, blob: any, lo: any, hi: any): number;
            tabfs_store(ino: any, pgoff: any, page: any): void;
            tabfs_stores(ino: any, pages: any, n: any): number;
            tabfs_load(ino: any, pgoff: any, page: any): 0 | 1;
            tabfs_drop(ino: any, from: any): void;
            tabfs_export_part(id: any, buf: any, len: any, n: any): number;
            tabfs_export(id: any, buf: any, len: any, n: any): number;
            tabfs_export_fail(id: any, err: any): void;
        };
        store: Map<any, any>;
        changed: Set<any>;
        mountStores: boolean;
        file: (e: {
            ino: number;
            blob: number;
            offset: number;
            backed: number;
            size: number;
        }) => Promise<Uint8Array>;
    } | {
        ({ memory, raise, defer }: {
            defer: any;
            memory: any;
            raise: any;
        }): {
            net_open(macPtr: any, mtuPtr: any): number;
            net_tx(segs: any, n: any, flags: any, tcp: any): number;
            net_rx_len(): any;
            net_rx(segs: any, n: any): any;
        };
        network: import("../host/tcpip.mjs").Network;
    } | {
        (ctx: any): {
            pod_read(ptr: any, len: any): number;
            pod_write(ptr: any, len: any): any;
        };
        sendBytes: (bytes: any) => void;
        send: (text: any) => void;
    })[];
    settings: {};
    first: any[];
    queue: any[];
    syncs: any[];
    resizes: any[];
    writeBackTimer: number;
    writing: any;
    again: any;
    /** resolves with the reason when the kernel ends ("halt", "restart", a panic), rejects when it fails */
    closed: Promise<any>;
    ended: (value: any) => void;
    failed: (reason?: any) => void;
    bootMemory: number | undefined;
    booted: ((failure: any) => void) | undefined;
    failure: any;
    /**
     * @param {object} o
     * @param {{kernel: WebAssembly.Module | BufferSource, cpu: WebAssembly.Module | BufferSource, init: Uint8Array}} o.modules
     *   A kernel for several CPUs (../smp.mjs) brings its own cpu.
     * @param {number} [o.memory] bytes (default 1 GiB)
     * @param {number} [o.reserve] bytes up to which setMemory can go (default 1 GiB, at least memory)
     * @param {number} [o.cpus] how many CPUs the machine has (default 1), up to the ones in the file of the kernel
     * @param {() => Worker} [o.spawnCPU] makes the worker of another CPU, which runs run() of
     *   ../host/kernelworker.mjs with the first message; the page must be cross-origin isolated
     * @param {() => object} [o.spawnCompiler] makes the way to another thread that compiles the hot code of
     *   the programs, a worker or a port with terminate(): compileFor() of ../host/ahead.mjs is at the other
     *   end. One thread is enough for all machines. Several CPUs compile their code themselves
     * @param {number} [o.jitThreshold] how many instructions of a page the CPU interprets until it compiles it (0: its default)
     * @param {string} [o.release] the version of the program that runs the machine, as 2.3.0: the model of the CPU in lscpu
     * @param {string} [o.product] the name of the computer in /sys/class/dmi/id, up to 63 bytes (default "tabernetes")
     * @param {(bytes: Uint8Array) => void} [o.onConsole] what the kernel writes, and the container
     *   with `console`
     * @param {(message: string) => void} [o.onFail] the machine failed after its boot
     * @param {(volume: string, error: Error) => void} [o.onVolumeError] a volume with a store could not be saved.
     *   The machine tries it again every few seconds, and calls this again after a minute, or for another reason
     */
    constructor(o: {
        modules: {
            kernel: WebAssembly.Module | BufferSource;
            cpu: WebAssembly.Module | BufferSource;
            init: Uint8Array;
        };
        memory?: number;
        reserve?: number;
        cpus?: number;
        spawnCPU?: () => Worker;
        spawnCompiler?: () => object;
        jitThreshold?: number;
        release?: string;
        product?: string;
        onConsole?: (bytes: Uint8Array) => void;
        onFail?: (message: string) => void;
        onVolumeError?: (volume: string, error: Error) => void;
    });
    /** Boots the kernel: resolves once init waits for the containers. */
    boot(): any;
    /**
     * What the machine is, before its first container starts.
     * @param {object} o
     * @param {string} [o.hostname]
     * @param {string} [o.ip] of eth0, with the gateway; the machine has addresses without it too
     * @param {string} [o.gateway]
     * @param {object} [o.files] path -> FileSpec, for the root of every container; /etc/hosts and
     *   /etc/resolv.conf are made when they are not in it
     * @param {Object<string, object>} [o.volumes] name -> VolumeSpec (index.d.mts); a volume with a
     *   store has it as an object here: {open(name)}, which resolves with the files of the volume (volume.mjs)
     * @param {boolean} [o.sharePID] the containers see the processes of each other, and PID 1 is the
     *   init of the machine; without it, each has a PID namespace of its own
     * @param {boolean} [o.several] more containers come after the start: also a first one that is
     *   alone gets a root beside the one of the machine
     * @param {number} [o.storage] bytes that df shows as the size of the root file system
     * @param {Object<string, string>} [o.sysctls] name (with dots) -> value
     */
    configure({ ip, gateway, volumes, ...rest }: {
        hostname?: string;
        ip?: string;
        gateway?: string;
        files?: object;
        volumes?: Record<string, object>;
        sharePID?: boolean;
        several?: boolean;
        storage?: number;
        sysctls?: Record<string, string>;
    }): void;
    /**
     * Makes a container without starting it.
     * @param {object} o ContainerOptions (index.d.mts), and
     * @param {{config: object, layers: Array<{index: {size: number, into(dest: Uint8Array): void}, blob: object}>}} o.image
     *   the lowest layer first; index and blob as openIndex and openData of layers.mjs return them
     * @param {boolean} [o.console] its output is the console of the machine, with the messages of
     *   the kernel (one container at most)
     * @param {number} [o.index] its number, when the caller counts containers that never came here
     * @param {number} [o.target] the number of a container whose processes it sees (kubectl debug)
     * @param {(bytes: Uint8Array) => void} [o.onOutput] gets its stdout and stderr, which never wait
     *   for a reader (a log). With console, the output is at onConsole of the machine
     * @param {boolean} [o.strictGroups] the groups that the image has for the user in /etc/group do
     *   not count
     * @param {(identity?: {uid: number, gid: number, groups: number[]}) => void} [o.onStart] identity:
     *   of its first process
     * @param {string} [o.terminationLog] a file in the container; what the program wrote into it
     *   (the first 4 KiB) comes with its exit
     * @param {(code: number, message: string, log: string, oom: boolean) => void} [o.onExit] message:
     *   why it did not start; log: of terminationLog; oom: the kernel killed it for lack of memory
     */
    create(o: {
        image: {
            config: object;
            layers: Array<{
                index: {
                    size: number;
                    into(dest: Uint8Array): void;
                };
                blob: object;
            }>;
        };
        console?: boolean;
        index?: number;
        target?: number;
        onOutput?: (bytes: Uint8Array) => void;
        strictGroups?: boolean;
        onStart?: (identity?: {
            uid: number;
            gid: number;
            groups: number[];
        }) => void;
        terminationLog?: string;
        onExit?: (code: number, message: string, log: string, oom: boolean) => void;
    }): Container;
    /**
     * Layers that a program of the machine mounts by itself (mount -t tabfs -o index=<the number that this
     * returns>), as the containerd of a node does it. Call it once the machine runs.
     * @param {{layers: Array<{index: object, blob: object}>}} image as the image of create
     */
    share(image: {
        layers: Array<{
            index: object;
            blob: object;
        }>;
    }): number;
    start(c: any): void;
    /** Resolves when the machine runs: init takes connections then. */
    up(): any;
    /**
     * Opens the volumes with a store. The caller does it before the first start, while it waits for
     * other things: the store opens files.
     */
    openVolumes(): Promise<void>;
    renew(c: any): void;
    /**
     * Replaces the files of a volume with files while the containers run. The top level of files has
     * directories whose names start with ".." and links into them: init adds the directories, then
     * points the links to them, one rename each, and removes what the volume has of both and files
     * does not. So a program sees the old files or the new ones.
     * @param {string} name
     * @param {Object<string, object>} files path -> FileSpec
     */
    updateVolume(name: string, files: Record<string, object>): void;
    command(line: any): void;
    /** Writes what the containers wrote until now to the stores of the volumes. */
    sync(): any;
    writeBack(fresh: any): any;
    /**
     * Opens a TCP connection to a port of the machine (TCPConnection of ../host/tcpip.mjs).
     * @param {number} port
     * @param {string} [from] the address that the machine sees, the gateway without it
     * @param {string} [to] 127.0.0.1 also reaches what listens there only
     */
    connect(port: number, from?: string, to?: string): import("../host/tcpip.mjs").TCPConnection;
    /** Memory in bytes, and the instructions of user code that ran. */
    stats(): {
        memory: number;
        instructions: number;
        cpu: number;
    };
    /**
     * Gives the machine another amount of memory, also while it runs. It rejects when that is more
     * than the reserve of the machine, or less than what is in use.
     * @param {number} bytes
     */
    setMemory(bytes: number): Promise<void>;
    /** Ends the kernel. sync() comes first when the volumes matter. */
    close(): void;
}
/**
 * The root file system of a machine that runs "warm": init starts a pod in it as "go" does, with
 * itself as the program, so the kernel runs the code of a pod start before the first pod needs it.
 * @param {Uint8Array} init
 * @returns {Array} a mount for ../host/tabfs.mjs
 */
export declare const warmRoot: (init: Uint8Array) => any[];
/**
 * Boots a machine that runs the "warm" command of init (../init/init.c) and is thrown away. V8
 * optimises the hot functions of the kernel and the CPU only after they ran for a while. Their
 * code is shared by all workers that got the same WebAssembly.Modules, so the first container of a
 * tab ran on baseline code.
 * @param {object} modules as for Machine
 * @param {number} [memory]
 * @param {() => object} [spawnCompiler] as for Machine
 * @returns {{done: Promise<void>, stop(): void}} stop it when a container comes: they share the cores
 */
export declare function exercise(modules: object, memory?: number, spawnCompiler?: () => object): {
    done: Promise<void>;
    stop(): void;
};
export {};
