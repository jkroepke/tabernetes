// tour walks a first-time visitor through what the cluster can do
// (terminal.ts). Each step explains a little and puts its command on the
// prompt: Enter runs it, the visitor may edit it first, Ctrl-C ends the tour.
// The commands are plain kubectl, so the visitor can type them again later.
// The last step offers to join a real node (join.ts).

const B = (s: string) => `\x1b[1m${s}\x1b[0m`;
const C = (s: string) => `\x1b[36m${s}\x1b[0m`;

// The image of the tour: small, has a linux/arm64 variant and busybox wget.
const IMAGE = "nginx:alpine";

export const steps = [
  {
    title: "A real Kubernetes in this tab",
    text: [
      "kube-apiserver, kube-controller-manager, kube-scheduler and kubectl are the",
      "upstream code, compiled to WebAssembly. They run in this browser, not on a server.",
    ],
    cmd: "kubectl version",
  },
  {
    title: "Every tab is a node",
    text: [
      "This tab is a node of the cluster. Open the page in a second tab and it joins",
      "as another node; the cluster lives as long as one tab is open.",
    ],
    cmd: "kubectl get nodes -o wide",
  },
  {
    title: "Run a container image from Docker Hub",
    text: [
      `The tab pulls the linux/arm64 variant of ${IMAGE}. Every pod gets a Linux kernel of`,
      "its own, compiled to WebAssembly. The image stays in the browser.",
    ],
    cmd: `kubectl create deployment web --image=${IMAGE} --replicas=2`,
  },
  {
    title: "Wait for the rollout",
    text: ["The Deployment controller makes a ReplicaSet, the scheduler places its pods."],
    cmd: "kubectl rollout status deployment/web",
  },
  {
    title: "Pods with their own IP",
    text: ["Each pod has an IP of the pod CIDR of its node."],
    cmd: "kubectl get pods -o wide",
  },
  {
    title: "A Service in front of the pods",
    text: [
      "A Service balances over the ready pods of the Deployment. The page is the cloud:",
      "the link below the terminal opens the load balancer in a new tab.",
    ],
    cmd: "kubectl expose deployment web --port=80 --type=LoadBalancer",
  },
  {
    title: "Cluster DNS and kubectl exec",
    text: [
      "kubectl exec runs wget in one of the pods. It finds the Service by its DNS name,",
      "and the request goes to one of the nginx pods.",
    ],
    cmd: "kubectl exec deploy/web -- wget -qO- http://web | grep title",
  },
  {
    title: "Logs",
    text: ["The console of the VM is the log of the container."],
    cmd: "kubectl logs deploy/web --tail=5",
  },
  {
    title: "Self-healing",
    text: ["Delete the pods: the ReplicaSet controller makes new ones at once."],
    cmd: "kubectl delete pods -l app=web --wait=false",
  },
  {
    title: "New pods",
    text: ["The new pods start from the image that the browser keeps: no second download."],
    cmd: "kubectl get pods",
  },
  {
    title: "Clean up",
    text: ["Tab nodes run up to 8 pods each. Make room for your own."],
    cmd: "kubectl delete deployment,service web",
  },
];

// more is said after the last step, before the question about join.
const more = [
  `${B("More to try")}`,
  `  ${C("kubectl port-forward deploy/<name> 8080:80 &")} then ${C("proxy 8080")}  opens a port of a pod in a new tab`,
  `  ${C("kubectl apply -f https://...")}  many add-ons run as they are, for example Traefik and CloudNativePG`,
];

// The commands that a page turns on (extras in terminal.ts).
const extra: Record<string, string> = {
  llm: `  ${C("llm")}   a language model on the GPU of this tab (WebGPU), as a Deployment`,
  doom: `  ${C("doom")}  KubeDoom: shoot the pods of the default namespace`,
};

// intro returns the lines that open the step i.
export function intro(i: number) {
  const s = steps[i];
  const lines = [""];
  if (i === 0) {
    lines.push(DIMMED("Tour: Enter runs the command on the prompt (edit it first if you like), Ctrl-C ends the tour."), "");
  }
  lines.push(`${B(`[${i + 1}/${steps.length}] ${s.title}`)}`, DIMMED(s.text.join(" ")));
  return lines;
}

const DIMMED = (s: string) => `\x1b[2m${s}\x1b[0m`;

// outro returns the lines after the last step. extras: the commands doom and llm, if they are on.
export function outro(extras: string[]) {
  return [
    "",
    ...more,
    ...extras.map((name) => extra[name]),
    `  ${C("help")}  all commands`,
    "",
    `${B("Join a real node")}`,
    DIMMED("join prints a docker run command. The container joins this cluster over WebRTC as a real " +
      "node with the kubelet and containerd: amd64 and arm64 images, every volume type."),
  ];
}

// A link to the page can bring command lines: #run=<command>&run=<command>.
// linked returns those of location.hash. Anybody can write such a link, so
// the terminal only puts them on the prompt, one after the other as in the
// tour, and nothing in them may hide a part of the command: they lose their
// control characters and invisible ones.
export function linked(hash: string) {
  return new URLSearchParams(hash.slice(1)).getAll("run").map((c) => c.replace(/\p{C}+/gu, " ").trim()).filter(Boolean);
}

// linkTo returns the link to page with commands. What a URL allows stays
// readable, except for the brackets and the quote, which end a link in Markdown.
export function linkTo(page: string, commands: string[]) {
  const encode = (c: string) => encodeURIComponent(c)
    .replace(/%(2F|3A|3D|2C|40)/g, decodeURIComponent).replaceAll("%20", "+")
    .replace(/['()]/g, (x) => `%${x.charCodeAt(0).toString(16)}`);
  const url = new URL(page);
  return `${url.origin}${url.pathname}#${commands.map((c) => `run=${encode(c)}`).join("&")}`;
}

// linkIntro returns the lines before the command i of n that a link brought.
export function linkIntro(i: number, n: number) {
  if (i > 0) return ["", DIMMED(`[${i + 1}/${n}]`)];
  return ["", DIMMED(`The link that you opened brings ${n === 1 ? "a command" : `${n} commands, one after the other`}. Read before you press Enter: it runs in this cluster. Ctrl-C drops ${n === 1 ? "it" : "them"}.`)];
}

export const joinQuestion = "Connect a node with Docker now? [y/N] ";
