/**
 * Organization names are free text shown to non-members, so the length is
 * capped against a crafted name. Callers also quote it.
 */
export function teamDisplayName(name: string): string {
  const trimmed = name.trim();
  return trimmed.length > 60 ? `${trimmed.slice(0, 60)}...` : trimmed;
}
