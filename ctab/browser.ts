// browserOf is "Safari 27.3 on iPhone": the OS image of another browser that is a node (guest.ts),
// and in the name of the computer that a pod sees (podworker.ts).
export function browserOf({ userAgent: ua, userAgentData }: { userAgent: string; userAgentData?: { platform: string } } = navigator) {
  const system = userAgentData?.platform || (/iPhone|iPad|Android/.exec(ua) ?? /Windows|Mac|Linux/.exec(ua))?.[0];
  // Edge names Chrome too, and Chrome names Safari
  const [name, version] = ([["Edge", /Edg(?:A|iOS)?\/(\d+)/], ["Firefox", /(?:Firefox|FxiOS)\/(\d+)/], ["Chrome", /(?:Chrome|CriOS)\/(\d+)/], ["Safari", /Version\/([\d.]+)/]] as const)
    .map(([n, re]) => [n, re.exec(ua)?.[1]]).find(([, v]) => v) ?? ["Browser", ""];
  return [name, version, system && `on ${system === "Mac" ? "macOS" : system}`].filter(Boolean).join(" ");
}
