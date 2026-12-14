import { RepositoriesPanel } from "@bento/web";
import { Frame, client } from "./_fixtures.js";

/** A project's checkouts, each with its build and check commands. */
export function TwoRepositories() {
  return (
    <Frame height={620}>
      <RepositoriesPanel client={client} projectId="prj1" onClose={() => {}} />
    </Frame>
  );
}
