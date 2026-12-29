// The arithmetic of the benchmarks.

export const median = (a) => { const s = [...a].sort((x, y) => x - y), n = s.length; return (s[(n - 1) >> 1] + s[n >> 1]) / 2; };
export const geomean = (a) => Math.exp(a.reduce((x, y) => x + Math.log(y), 0) / a.length);

/** what a run of a pod says: the time of each step, or the lines of tools.sh */
export function values({ steps }, { ms, console: text }) {
  if (steps) return Object.fromEntries(Object.keys(steps).map((name, i) => [name, { value: ms[i], unit: "ms", less: true }]));
  const got = {};
  for (const [line, name, value, unit] of text.matchAll(/^T (\S+) (\S*) (\S+)\r?$/gm)) {
    if (!(Number(value) > 0)) throw new Error(`no number: ${line}\n${text.slice(-2000)}`);
    got[name] = { value: Number(value), unit };
  }
  if (!Object.keys(got).length) throw new Error(`no numbers: ${text.slice(-2000)}`);
  return got;
}

/** half of the range of the middle half of the values, as a share of the median. Of up to four values: of all of them */
export function noise(a) {
  const s = [...a].sort((x, y) => x - y), last = s.length - 1;
  return (s[Math.ceil(0.75 * last)] - s[Math.floor(0.25 * last)]) / 2 / median(a);
}

/** less than this is not worth a word, however sure it is */
const WORTH = 0.03;
/** with fewer values of a build, chance decides too often */
const ENOUGH = 3;

/**
 * @param {{less?: boolean, old: number[], new: number[]}} test less: less is better
 * @returns {{old: number, new: number, speed: number, noise: number, verdict: "slower" | "faster" | "same"}}
 *   the medians; speed: how many times as fast the new build is; noise: the larger one of both builds
 */
export function compare(test) {
  const old = median(test.old), next = median(test.new), speed = test.less ? old / next : next / old;
  // of all pairs of an old and a new value, the share in which the new build is faster; the same value counts half
  let wins = 0;
  for (const a of test.old) for (const b of test.new) wins += a === b ? 0.5 : (test.less ? b < a : b > a) ? 1 : 0;
  const share = wins / (test.old.length * test.new.length);
  const verdict = Math.min(test.old.length, test.new.length) < ENOUGH ? "same" : speed < 1 - WORTH && share <= 0.1 ? "slower" : speed > 1 + WORTH && share >= 0.9 ? "faster" : "same";
  return { old, new: next, speed, noise: Math.max(noise(test.old), noise(test.new)), verdict };
}

/**
 * Compares two sides of a result: the values of each pass, `[[1, 2, 3], [2, 3, 4]]`. A tab can be faster than the next one for
 * as long as it is open (lz4 by 8 % with the same build), and the values of one pass come from one tab. So what looks different
 * gets a second pass, and has to be slower, or faster, in each of them.
 * @param {number[][]} old
 * @param {number[][]} next
 * @param {boolean} [less]
 */
export function judge(old, next, less) {
  const c = compare({ less, old: old.flat(), new: next.flat() });
  if (old.length === next.length && !old.every((o, i) => compare({ less, old: o, new: next[i] }).verdict === c.verdict)) c.verdict = "same";
  return c;
}

/**
 * The speed of each release against the first one. A computer is not equally fast every day, so values of
 * different days say nothing. But the two builds of one run took turns, so their ratios can be multiplied.
 * @param {{old: string, new: string, tests: Record<string, [number, number, "less"?]>}[]} runs the later one of two equal pairs counts
 * @returns {{releases: string[], tests: Record<string, (number | undefined)[]>}}
 */
export function chained(runs) {
  const releases = [runs[0].old], steps = new Map();
  for (const r of runs) {
    if (!releases.includes(r.old)) continue; // no way from the first release to this one
    if (!releases.includes(r.new)) releases.push(r.new);
    if (releases.indexOf(r.new) > releases.indexOf(r.old)) steps.set(r.new, r);
  }
  const tests = {};
  for (const name of new Set([...steps.values()].flatMap((r) => Object.keys(r.tests)))) {
    const speeds = [runs.find((r) => r.old === releases[0] && name in r.tests) && 1];
    for (const release of releases.slice(1)) {
      const { old, tests: { [name]: t } } = steps.get(release), from = releases.indexOf(old);
      if (t) speeds[from] ??= 1; // a test that is newer than the first release starts at its first run
      speeds.push(t && speeds[from] * (t[2] === "less" ? t[0] / t[1] : t[1] / t[0]));
    }
    tests[name] = speeds;
  }
  return { releases, tests };
}
