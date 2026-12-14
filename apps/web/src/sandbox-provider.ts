/** A run's sandbox provider in words, for beta testers only; null when unknown. */
export function sandboxProviderWords(provider: string | null | undefined): string | null {
  if (!provider) return null;
  switch (provider) {
    case "sprite":
      return "Fly sprite";
    case "modal":
      return "Modal";
    case "docker":
      return "Docker";
    case "local-process":
      return "Local process";
    default:
      return provider;
  }
}
