// Types that several files of ctab/ share.
import type { isolatedWorkers } from "./isolated.ts";
import type { Peer } from "./links.ts";
import type { Network } from "../vm/host/tcpip.ts";

export type Bytes = Uint8Array<ArrayBuffer>;
/** Posts a message to the worker of a pod or a node. */
export type Send = (message: object, transfer?: Transferable[]) => void;

/** What the ways between the pods and the gateway use of a Network, and what a Router (of a node) has too. */
export type PacketNetwork = Pick<Network, "spares" | "recycle" | "defer"> & { flows: Pick<Network["flows"], "receive" | "unlink"> };

/** A UDP flow or a ping of the pod (Flow in vm/host/flows.ts). */
export type Flow = ReturnType<Network["flows"]["open"]>;

/** The mirrors of the registries (the option registry of createCluster). */
export type Registry = string | Record<string, string | { url: string; headers?: Record<string, string>; parts?: string }>;

/** Which images come through a node of join --docker while one is connected: of registries without a mirror, all, or none. */
export type NodeMirror = "fallback" | "first" | false;
/** Which images come through the browser extension while there is one, as for NodeMirror. */
export type ExtensionMirror = "fallback" | "first" | false;
/** A browser extension that gets images for the page. */
export interface Extension {
  readonly name: string;
  readonly version: string;
  /** The registries that it knows: `["docker.io", "ghcr.io", ...]`. */
  readonly registries: readonly string[];
}
/** A gateway to the internet (gatewayOption in gateway.ts). */
export interface GatewayAddress { url: string; token: string }
/** false: also no node of join --docker */
export type Internet = GatewayAddress | false | undefined;

/** An error of a worker, as far as it can be passed on. */
export type WorkerFailure = Partial<Pick<ErrorEvent, "message" | "filename" | "lineno" | "colno">>;

/** A Worker, as far as vm.ts uses one: a real one, one of the isolated frame, or one of the tab (remoteWorker in web/src/bridge.ts). */
export interface PodWorker {
  onmessage: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
  postMessage(message: any, transfer?: Transferable[]): void;
  terminate(): void;
  /** What the start message needs for more than one CPU, null without them (severalWorker in vm.ts). */
  several?: Promise<object | null>;
}
/** Makes a worker in the tab, for a shared worker, which cannot. */
export type Spawn = (url: string, options?: { direct?: boolean; several?: string }) => PodWorker;
/** Starts a worker in the isolated frame. */
export type Isolated = ReturnType<typeof isolatedWorkers> | undefined;

/** The files of the VMs. */
export interface VMFiles {
  /** of the kernel */
  version: string;
  /** why this browser runs no containers, or "" */
  unsupported: string;
  workerURL: string;
  kernelURL: string;
  /** the kernel for more than one CPU, which brings its CPUs */
  severalURL?: string;
  cpuURL: string;
  initURL: string;
  /** the worker that unpacks a kernel with zstd (.zst) */
  unzstdURL?: string;
}
/** The options of vmAPI (vm.ts). */
export interface VMOptions extends VMFiles {
  registry?: Registry;
  /** The gateway for what the pods open outside the cluster. Without it, a node of join --docker is one while it is connected (nodegateway.ts), unless it is false. */
  internet?: Internet;
  nodeMirror?: NodeMirror;
  extension?: ExtensionMirror;
  /** Whether a machine may have more than one CPU (lib.ts). */
  several?: boolean;
  /** No VM ahead of the next pod, for a phone or tablet with little memory (guest.ts). */
  noSpare?: boolean;
  isolated?: Isolated;
  /** The tab that should carry the connections to a node that is the gateway. */
  tab?: string;
  spawn?: Spawn;
  /** The VM of a node (vmnode.ts), always with the kernel for several CPUs: neither the prepared worker of the first pod nor a spare one is for it. */
  node?: boolean;
}

/** What a machine uses. */
export interface MachineUse {
  name: string;
  /** seconds */
  cpu: number;
  memory: number;
  received: number;
  sent: number;
}

/** A TCP connection to or from a pod (vm.ts). */
export interface Conn {
  write(data: Uint8Array, owned?: boolean): void;
  read(n: number): void;
  end(): void;
  close(): void;
}

/** The events of a TCP connection to or from a pod. */
export interface ConnEvents {
  onConnect(): void;
  onData(data: Bytes): void;
  /** The pod sent a FIN. */
  onEnd(): void;
  /** The connection is gone. */
  onClose(): void;
}

/** A file of a volume (vmFile in k8s/tabernetes/podconfig.go). */
export interface VolumeFile { path: string; data: Uint8Array | string; mode: number; uid?: number }
/** A volume of a pod (vmVolume.js in k8s/tabernetes/volumes.go). */
export interface Volume {
  medium?: string;
  sizeLimit?: number;
  fsGroup?: number;
  files?: VolumeFile[];
  /** where a container mounts another volume below this one */
  dirs?: string[];
  /** the name of a persistent volume */
  pv?: string;
  /** an image volume */
  image?: string;
  host?: { link?: string; file?: string; dir?: number };
}

/** A container of a pod (vmContainer in k8s/tabernetes/vm.go). */
export interface ContainerSpec {
  /** its index in the pod; a pod or node with one container may leave it out */
  index?: number;
  name: string;
  image: string;
  pullPolicy: string;
  command?: string[];
  args?: string[];
  /** NAME=value */
  env?: string[];
  workingDir?: string;
  user?: string;
  stdin?: boolean;
  stdinOnce?: boolean;
  tty?: boolean;
  /** its output is the console of the pod */
  console?: boolean;
  mounts?: { src: string; dst: string; ro?: boolean }[];
  groups?: number[];
  strictGroups?: boolean;
  capabilities?: string[];
  noNewPrivileges?: boolean;
  readOnly?: boolean;
  terminationLog?: string;
  /** the index of the container whose processes a debug container sees */
  target?: number;
  /** of add: starts at once */
  start?: boolean;
}
/** The env and the volumes of a pod (configJS in k8s/tabernetes/podconfig.go). */
export interface PodConfig {
  containers?: Record<string, Partial<ContainerSpec>>;
  volumes?: Record<string, Volume>;
  /** the containers that do not start, because a part of their env is missing */
  skip?: string[];
}

/** What start of vmAPI takes. */
export interface StartOptions {
  hostname: string;
  ip: string;
  gateway: string;
  containers: ContainerSpec[];
  /** the indexes of the containers that start at once */
  start: (string | number)[];
  /** the pod has more than one container */
  several?: boolean;
  /** the images of containers that add brings later */
  early?: { image: string; pullPolicy: string }[];
  imageVolumes?: { index: number; name: string; image: string; pullPolicy: string }[];
  /** bytes, 0 for automatic */
  memory: number;
  /** bytes that setMemory can reach */
  reserve?: number;
  /** how many it may use */
  cpus: number;
  sharePID?: boolean;
  sysctls?: Record<string, string>;
  /** Without it, the config comes later (Handle.config). */
  config?: PodConfig;
  clusterCIDRs?: string[];
  serviceIPs?: string[];
  clusterDNS?: string;
  egress?: boolean;
  /** what the volume .node has (nodeVolume in podconfig.go) */
  nodeFiles?: Record<string, any>;
  resolvConf?: string;
  // of a node (vmnode.ts)
  node?: boolean;
  cluster?: string;
  mirrors?: Record<string, unknown>;
  hosts?: string;
}

/** What the pod tells its kubelet. i: the index of a container. */
export interface PodEvents {
  pulling(i: number): void;
  /** the bytes of the image, only of a node */
  progress?(p: { loaded: number; total: number }): void;
  pulled(i: number, info: { present: boolean; size: number; imageID: string; stopSignal?: string; user?: string; ms: number }): void;
  started(i: number, info: { memory: number; identity?: { uid: number; gid: number; groups: number[] } }): void;
  console(text: string): void;
  log(i: number, text: string): void;
  /** message: why the entrypoint did not start. oom: it was killed for lack of memory. */
  exit(i: number, code: number, message: string, log: string, oom: boolean): void;
  /** message: why the VM did not get the limit */
  memory?(bytes: number, message: string): void;
  /** never: not present with the pull policy Never. i: -1 for the pod (the VM). volume: the persistent volume that it did not get. */
  error(message: string, pull: boolean, never: boolean, i: number, volume: string): void;
  /** a persistent volume was not saved */
  unsaved?(volume: string, message: string): void;
  /**
   * The pod opens a TCP connection into the cluster network, or sends the first packet of a UDP flow or a ping. Answer
   * with forward, outside, accept, answer, refuse or drop. via: the "ip:port" where a UDP flow went until now.
   */
  dial?(id: number, proto: string, ip: string, port: number, via: string): void;
  dns?(query: Bytes, reply: (answer: Uint8Array | null) => void): void;
}

/** The VM of a pod or a node. */
export interface Handle extends Peer {
  /** Changes the memory limit (memory of PodEvents tells the end). */
  setMemory(bytes: number): void;
  /** Resolves with the seconds that the threads of its CPUs worked, or never when it is gone. */
  cpuTime(): Promise<number>;
  /** The endpoints of a Service with UDP changed: the flows through Services ask again (dial with via). */
  recheck(): void;
  /**
   * Opens a TCP connection to port of the pod, from the gateway. flow: the reader calls read() of the connection.
   * to: another address of the pod than its own (127.0.0.1).
   */
  connect(port: number, onConnect: () => void, onData: ConnEvents["onData"], onEnd: () => void, onClose: () => void, flow?: boolean, to?: string): Conn;
  /** Completes a connection that the pod opened (dial). */
  accept(id: number, onData: ConnEvents["onData"], onEnd: () => void, onClose: () => void, flow?: boolean): Conn;
  /** The way of a node to Go for its flows (nodePeer in links.ts). */
  uplink(port: MessagePort): void;
  /** Whether the pod may reach names outside the cluster (a NetworkPolicy, k8s/tabernetes/netpol.go). */
  egress(allowed: boolean): void;
  /** Names the addresses of Services outside clusterCIDRs (k8s/tabernetes/clusternet.go). */
  serviceIPs(ips: string[]): void;
  /** Gives the env and the volumes, when the start had none. */
  config(c: PodConfig): void;
  /** Replaces the files of a volume with files in the running pod. */
  update(name: string, volume: Volume): void;
  /** Sends a line to init: start <i>, kill <i> <signal>. */
  command(line: string): void;
  /**
   * Brings a container into the running pod: one behind the init containers when it is its turn (early named its
   * image), one with a new image, kubectl debug.
   */
  add(c: ContainerSpec): void;
  /** Ends the VM. Resolves once the persistent volumes are written back, or the worker says nothing for 9 s. */
  stop(): Promise<void>;
}

export type { ImageConfig } from "../vm/api/public.ts";
export type { MachineImage } from "../vm/api/machine.ts";
export type { PulledImage } from "../vm/api/images.ts";

/** The start message of the worker: what start of vmAPI got, and what vm.ts and postStart add. */
export interface StartMessage extends StartOptions, Omit<BootMessage, "cpus"> {
  registry?: Registry;
  internet?: GatewayAddress | { node: boolean } | false;
  nodeMirror?: NodeMirror;
  extension?: ExtensionMirror;
}
/** What a VM boots with. */
export interface BootMessage {
  kernelURL: string;
  cpuURL?: string;
  initURL: string;
  kernelModule?: WebAssembly.Module;
  cpuModule?: WebAssembly.Module;
  cpus?: number;
  reserve?: number;
  /** of warm: warms the code of the kernel too */
  exercise?: boolean;
}
