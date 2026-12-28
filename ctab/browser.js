// browserOf is "Safari 27.3 on iPhone": the OS image of another browser that is a node (guest.js),
// and in the name of the computer that a pod sees (podworker.js).
export function browserOf({ userAgent: ua, userAgentData } = navigator) {
  const system = userAgentData?.platform || (/iPhone|iPad|Android/.exec(ua) ?? /Windows|Mac|Linux/.exec(ua))?.[0];
  // Edge names Chrome too, and Chrome names Safari
  const [name, version] = [["Edge", /Edg(?:A|iOS)?\/(\d+)/], ["Firefox", /(?:Firefox|FxiOS)\/(\d+)/], ["Chrome", /(?:Chrome|CriOS)\/(\d+)/], ["Safari", /Version\/([\d.]+)/]]
    .map(([n, re]) => [n, re.exec(ua)?.[1]]).find(([, v]) => v) ?? ["Browser", ""];
  return [name, version, system && `on ${system === "Mac" ? "macOS" : system}`].filter(Boolean).join(" ");
}
