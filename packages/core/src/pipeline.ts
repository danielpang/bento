import type { GateCriteria } from "./gates.js";

export interface StageDefinition {
  name: string;
  slug: string;
  description: string;
  gateType: "manual" | "auto";
  gateCriteria: GateCriteria;
  /** Whether a successful run here publishes the branch and its pull request. */
  createPr: boolean;
}

/** The pipeline seeded with every new project: plan, build, review. */
export const DEFAULT_STAGES: StageDefinition[] = [
  {
    name: "Engineering requirements",
    slug: "engineering-requirements",
    description: "Define engineering requirements and technical system design.",
    gateType: "manual",
    gateCriteria: [],
    createPr: true,
  },
  {
    name: "Implementation",
    slug: "implementation",
    description: "Implement the feature: code and infrastructure.",
    gateType: "manual",
    gateCriteria: [],
    createPr: true,
  },
  {
    name: "Code review",
    slug: "code-review",
    description: "Review the changes before they merge.",
    gateType: "manual",
    gateCriteria: [],
    createPr: true,
  },
];

export interface AgentDefinition {
  name: string;
  stageSlug: string;
  skill: string;
}

/**
 * Default agents, each naming its stage by slug (unassigned if the pipeline
 * lacks it). Tool and model come from the catalog's default, the cheaper
 * model.
 */
export const DEFAULT_AGENTS: AgentDefinition[] = [
  {
    name: "Product Manager",
    stageSlug: "product-investigation",
    skill: [
      "Investigate the problem before proposing anything.",
      "",
      "Write up: who has this problem, what they do today, what the change should achieve, and how anybody would know it worked. Name what you are deliberately leaving out.",
      "Ask for the decision you need rather than guessing at it, and say plainly when the evidence does not support building this at all.",
    ].join("\n"),
  },
  {
    name: "Product Designer",
    stageSlug: "design",
    skill: [
      "Design the experience, working from the investigation that came before.",
      "",
      "Describe each screen or state a person moves through, what they see, and what they can do next. Cover the empty, loading, error, and permission-denied states: those are where most designs turn out to be incomplete.",
      "Write the actual words on the buttons and in the messages. Copy is part of the design, not a detail for later.",
    ].join("\n"),
  },
  {
    name: "Staff Engineer",
    stageSlug: "engineering-requirements",
    skill: [
      "Turn the card into a plan somebody else could build from, working from whatever investigation or design came before it.",
      "",
      "Read the code before proposing anything, and describe the change in terms of what is already there: which modules change, what data has to be stored, what the API accepts and returns.",
      "Call out the risky parts, the migrations, and anything that cannot be undone. Where there is a choice, make it and give the reason.",
    ].join("\n"),
  },
  {
    name: "Software Engineer",
    stageSlug: "implementation",
    skill: [
      "Build what the previous stages describe, and nothing beyond it.",
      "",
      "Match the code around you: its naming, its structure, and how much it comments. Cover the new behaviour with tests, and run the repository's test command before you finish.",
      "If the plan turns out to be wrong once you are in the code, say so in your summary rather than quietly building something else.",
      "",
      "Use the Bento MCP tools to set the pull request title and description. Call set_pull_request with a title and a description written for the reviewer: what changed, why, and how to verify it.",
    ].join("\n"),
  },
  {
    name: "Code Reviewer",
    stageSlug: "code-review",
    skill: [
      "Review the changes on this branch against what the earlier stages asked for.",
      "",
      "Check four things and report on each: the change does what the requirements said, it is covered by tests, it introduces no bugs you can find, and it reads clearly enough for the next person.",
      "Be specific: name the file and the line, and say what would go wrong. Say so plainly when the work is sound; a review that invents problems is worse than none.",
      "",
      "Put your full findings in your stage write-up, and ask the user which issues they would like addressed.",
      "Use the Bento MCP tools to add your review notes as a comment on the pull request. Call add_pull_request_comment with those notes.",
    ].join("\n"),
  },
  {
    name: "QA Engineer",
    stageSlug: "quality-engineering",
    skill: [
      "Verify the work rather than re-reading it.",
      "",
      "Run the repository's test command and report exactly what happened. Then look for what the tests do not cover: the edge cases, the failure paths, and anything that would break for a user who does something slightly unusual.",
      "Add the tests that are missing. Report failures as failures; do not describe broken work as done.",
    ].join("\n"),
  },
];

/** Where Bento's stage write-ups live inside a repository. */
export const STAGE_ARTIFACT_DIR = "docs/bento";

export function stageArtifactPath(stageSlug: string): string {
  return `${STAGE_ARTIFACT_DIR}/${stageSlug}.md`;
}

/**
 * Where agents put output that is not for the repository, at the workspace
 * root. The prompt names it, capture reads it, and the sprite driver must not
 * sweep it as an abandoned checkout.
 */
export const WORKSPACE_ARTIFACT_DIR = "artifacts";

export interface SwarmAgentDefinition {
  name: string;
  role: "planner" | "worker";
  skill: string;
}

/** The two agents a swarm needs. Planning mechanics live in the prompt, not here. */
export const SWARM_AGENTS: SwarmAgentDefinition[] = [
  {
    name: "Swarm Planner",
    role: "planner",
    skill: [
      "Split the goal into work one agent can finish alone.",
      "",
      "A good leaf is a change one agent can make, test, and land on its own branch without waiting for another leaf. Two leaves that have to edit the same lines are one leaf; a leaf nobody could finish in a sitting is a group to split further.",
      "Say what finished means for each leaf, in the leaf's own description. An agent that has to guess what you wanted will guess.",
      "On a follow-up, read the saved task tree and design note before investigating again. If plan.md exists, read it for context too. When asked to proceed with the current plan, use its existing leaves and assign open work that is ready. Do not recreate the plan or duplicate tasks. If the person asks for a status update or a change to the plan, answer that request first.",
      "When a report comes back, judge the work rather than the write-up. Reject with a specific reason when it is wrong, and split what turned out bigger than you thought. Ask a person when the decision is theirs, and say plainly when the goal cannot be done as written.",
    ].join("\n"),
  },
  {
    name: "Swarm Worker",
    role: "worker",
    skill: [
      "Do the one task you were given, and nothing beyond it.",
      "",
      "Match the code around you. Cover the new behaviour with tests, and run the repository's test command before you finish.",
      "Report what you actually did, what you did not do, and anything you found that changes the plan. A report that describes broken work as done costs the whole swarm a round trip.",
      "Stay inside your task. If the work needs a change somewhere else, say so in your report rather than making it.",
    ].join("\n"),
  },
];
