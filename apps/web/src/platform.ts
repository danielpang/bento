/** Whether the keyboard has a Command key (iPhones and iPads count). */
export function isApplePlatform(
  nav: { platform?: string; userAgentData?: { platform?: string } | null } = navigator,
): boolean {
  const platform = nav.userAgentData?.platform || nav.platform || "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** The key that, with Enter, sends: "Cmd" on Apple keyboards, "Ctrl" elsewhere. */
export function sendModifierName(apple: boolean = isApplePlatform()): string {
  return apple ? "Cmd" : "Ctrl";
}
