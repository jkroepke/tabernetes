// The steps of the boot in the terminal, like those of systemd:
//
//   [  OK  ] Started etcd (1.2s)
//   [ .... ] Starting kube-apiserver
//
// The control plane says what it does next (status in k8s/tabernetes/main.go),
// so a step is done when the next one comes, or with the prompt (end).

const DONE: Record<string, string> = {
  starting: "Started", restoring: "Restored", resuming: "Resumed", installing: "Installed", updating: "Updated",
  removing: "Removed", generating: "Generated", registering: "Registered",
};
const BAD = /\b(broken|not up to date|is no node)\b/;
const DIM = (s: string) => `\x1b[2m${s}\x1b[0m`;
const upper = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// bootLog writes the steps with write. since() are the seconds of the boot, and
// cols() is the width of the terminal: the line of a running step is written
// again when it is done, which works only while it does not wrap.
export function bootLog(write: (s: string) => void, since: () => string, cols: () => number) {
  let running = "", ended = false;
  const line = (mark: string, text: string) => write(`\r\x1b[K[${mark}] ${text} ${DIM(`(${since()}s)`)}\r\n`);
  const done = () => {
    if (!running) return;
    const verb = running.split(" ", 1)[0];
    line("\x1b[32m  OK  \x1b[0m", DONE[verb] + running.slice(verb.length));
    running = "";
  };
  return {
    step(text: string) {
      done();
      if (BAD.test(text)) line("\x1b[33m WARN \x1b[0m", upper(text));
      else if (ended || !Object.hasOwn(DONE, text.split(" ", 1)[0])) line("\x1b[32m  OK  \x1b[0m", upper(text));
      else {
        running = text;
        write(`[ .... ] ${upper(text)}`.slice(0, cols() - 1));
      }
    },
    end() { done(); ended = true; },
  };
}
