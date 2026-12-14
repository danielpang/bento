import { GitHubTokenCard } from "@bento/web";
import { Surface, client } from "./_fixtures.js";

/**
 * The GitHub section of Settings: the token Bento pushes and opens pull
 * requests with.
 */
export function Saved() {
  return (
    <Surface>
      <div style={{ maxWidth: 640 }}>
        <GitHubTokenCard client={client} />
      </div>
    </Surface>
  );
}
