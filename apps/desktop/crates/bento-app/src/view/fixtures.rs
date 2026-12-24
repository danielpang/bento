//! Answers that hold views, for the scenes.

pub const QUESTION: &str = "How does a run get its sandbox, and what happens when one fails?";

pub const ANSWER: &str = r#"Every run gets its machine through `provisionWorkspace`. Here is the shape of it.

```view
<Grid columns={3}>
  <Stat label="Drivers" value="2" hint="Docker and local process" />
  <Stat label="Restarts" value="3" hint="Before the planner is told" tone="info" />
  <Stat label="Idle reap" value="5 days" hint="A card left on the board" />
</Grid>

<Tabs>
  <Tab label="Docker">
    <Keys>
      <Key label="Setting">`BENTO_SANDBOX_DRIVER=docker`, the default</Key>
      <Key label="Machine">One container per card, kept until the card is done</Key>
      <Key label="Keys">Provider keys stay on the server. The sandbox holds a run token.</Key>
    </Keys>
  </Tab>
  <Tab label="Local process">
    <Keys>
      <Key label="Setting">`BENTO_SANDBOX_DRIVER=local-process`</Key>
      <Key label="Machine">A process on this machine, in a worktree of the repository</Key>
      <Key label="Keys">The agent is the user, so it reads the environment the keys came from.</Key>
    </Keys>
  </Tab>
</Tabs>

<Columns>
  <Card title="The project's failure">
    Git refused the checkout. The run shows git's own words, because that is what you have to fix.

    <Badge tone="warning">Counts as the work's</Badge>
  </Card>
  <Card title="The sandbox's failure">
    The machine could not be made, or it stopped under the agent. The run is started again.

    <Badge tone="success">Not billed</Badge>
    <Badge>Up to 3 restarts</Badge>
  </Card>
</Columns>

<Callout tone="warning" title="One place provisions">
  Do not add a second path that makes a machine. `candidateDrivers` is the only place a setting is read.
</Callout>

<Details summary="Where the fault is decided">
  The code that catches a failure hands `finishRun` a `RunFault`. It is never read from the sentence the run shows.
</Details>
```

Ask if you want the reap rules next."#;

pub const CODE_QUESTION: &str = "Where is a caller's reach decided, and what did the fix change?";

pub const CODE_ANSWER: &str = r#"Every handler resolves its row through an access helper. The route that skipped it is fixed.

```view
<Steps>
  <Step title="The helper decides">
    A miss is a 404, so a probe cannot learn whether an id exists.

    <Code file="apps/server/src/access.ts" lines="88-94">
      export async function getAccessibleRun(ctx: Ctx, c: Context, id: string) {
        const run = await ctx.db.query.agentRuns.findFirst({ where: eq(agentRuns.id, id) });
        if (!run) return null;
        return (await canAccessProject(ctx, c, run.projectId)) ? run : null;
      }
    </Code>
  </Step>
  <Step title="The route calls it">
    <Diff file="apps/server/src/routes/runs.ts">
      @@ -41,7 +41,7 @@ export const runs = new Hono()
         .post("/:id/cancel", async (c) => {
      -    const run = await db.query.agentRuns.findFirst({ where: eq(agentRuns.id, id) });
      +    const run = await getAccessibleRun(ctx, c, c.req.param("id"));
           if (!run) return c.json({ error: "not found" }, 404);
    </Diff>
  </Step>
  <Step title="A test holds it">
    <Tree title="What changed">
      apps/server/src/
        access.ts
        routes/
          runs.ts  # the fix
          runs.test.ts  # a stranger's id is a 404
    </Tree>
  </Step>
</Steps>
```"#;

/// [`ANSWER`] cut off partway, as a draft has it.
pub fn arriving() -> &'static str {
    let cut = ANSWER.find("<Key label=\"Keys\">Provider").unwrap_or(ANSWER.len());
    &ANSWER[..cut]
}

/// A block the reader refuses, which stays the code it is.
pub fn refused() -> String {
    format!("This one is too deep to draw.\n\n```view\n{}Deep{}\n```", "<Card>".repeat(40), "</Card>".repeat(40))
}

/// The first view block of `text`, as the renderer is handed it.
pub fn block(text: &str) -> &str {
    let from = text.find("```view\n").map_or(0, |at| at + 8);
    &text[from..from + text[from..].find("```").unwrap_or(text.len() - from)]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_answer_reads_clean_and_the_deep_block_is_refused() {
        let view = bento_view::parse(block(ANSWER)).unwrap();
        assert!(view.notes.is_empty(), "{:?}", view.notes);
        assert!(!view.open);
        assert!(bento_view::parse(block(&refused())).is_err());
        let code = bento_view::parse(block(CODE_ANSWER)).unwrap();
        assert!(code.notes.is_empty(), "{:?}", code.notes);
    }
}
