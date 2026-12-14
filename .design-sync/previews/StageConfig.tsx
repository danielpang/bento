import { StageConfig } from "@bento/web";
import { Frame, client, features, profiles, stages } from "./_fixtures.js";

/**
 * The pipeline: one card per stage, in order, with its agent and how a card
 * leaves it.
 */
export function Pipeline() {
  return (
    <Frame height={640}>
      <StageConfig
        client={client}
        projectId="prj1"
        pipelineId="pl1"
        stages={stages}
        features={features}
        profiles={profiles}
        onClose={() => {}}
        onChanged={() => {}}
      />
    </Frame>
  );
}
