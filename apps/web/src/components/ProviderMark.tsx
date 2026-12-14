import { providerForProfile } from "@bento/core";

/** Poolside publishes this mark in its own n8n node; the catalog has no embedded logo. */
export function providerLogoUrl(provider: { id: string; logo: string }): string {
  return provider.logo || (provider.id === "poolside" ? "/poolside.png" : "");
}

/** The fake agent resolves to no provider and renders nothing. */
export function ProviderMark({
  cli,
  model,
  decorative = false,
}: {
  cli: string;
  model: string;
  decorative?: boolean;
}) {
  const provider = providerForProfile(cli, model);
  if (!provider) return null;
  const logo = providerLogoUrl(provider);
  if (!logo) return null;
  return (
    <img
      className="provider-logo"
      src={logo}
      alt={decorative ? "" : provider.name}
      aria-hidden={decorative || undefined}
      title={provider.name}
    />
  );
}
