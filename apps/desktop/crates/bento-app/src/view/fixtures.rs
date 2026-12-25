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

pub const ACT_QUESTION: &str = "Where should the retry limit live, and how do I try the fix?";

pub const ACT_ANSWER: &str = r#"The limit is read in two places today. Both are short.

```view
<Columns>
  <Card title="Where it is read">
    <Open file="apps/server/src/infra-failures.ts" line={26}>The rules</Open>
    <Open file="apps/server/src/orchestrator/swarm/coordinator.ts" line={388} />
  </Card>
  <Card title="Try it">
    <Copy label="Run the failing test">
    pnpm --filter @bento/server test -- --test-name-pattern "restarts a leaf"
    </Copy>
  </Card>
</Columns>

<Callout tone="info" title="One decision is yours">
  A constant is simpler. A setting lets a slow machine wait longer, and is one more thing to explain.
</Callout>

<Choices>
  <Choice>Keep it a constant</Choice>
  <Choice>Make it a setting</Choice>
  <Choice>Show me both diffs first</Choice>
</Choices>
```
"#;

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

pub const DATA_QUESTION: &str = "Which driver should the Mac app default to, and what does each cost?";

pub const DATA_ANSWER: &str = r#"I measured both drivers on ten runs each. Local process is the better default.

```view
<Compare>
  <Option title="Local process" recommended>
    Starts in under a second and needs nothing installed. The agent runs as you.
  </Option>
  <Option title="Docker">
    Isolated from your files, but needs Docker running and a first pull of the image.
  </Option>
</Compare>

<Table sortable>
| Driver | Boot | Memory | Isolated |
| --- | ---: | ---: | --- |
| Local process | 0.8 s | 120 MB | No |
| Docker | 6.4 s | 410 MB | Yes |
| Docker, cold image | 48 s | 410 MB | Yes |
</Table>

<Chart kind="bar" title="Seconds to the first agent line" unit="s">
| Driver | Seconds |
| --- | --- |
| Local process | 0.8 |
| Docker | 6.4 |
| Docker, cold | 48 |
</Chart>

<Diagram title="Where a run's machine comes from">
flowchart LR
  Run --> Pick{Driver}
  Pick --> Docker
  Pick --> Local[Local process]
</Diagram>

<Timeline>
  <Event when="Dec 12" title="Docker only">Every run needed a container.</Event>
  <Event when="Dec 19" title="Local process added">For machines without Docker.</Event>
  <Event when="Today">Measured both.</Event>
</Timeline>

<Image src="artifacts/boot-times.png" alt="The boot times as the benchmark printed them" />
```"#;

/// Data that is awkward to draw: cards of uneven height, long cells, long bar names, small values.
pub const DATA_HARD_ANSWER: &str = r#"Here is the fuller picture.

```view
<Compare>
  <Option title="Keep both drivers">Nothing changes.</Option>
  <Option title="Local process only" recommended>
    Removes the Docker driver and everything that provisions for it. People who want isolation would need another way to get it, which is the main cost of this option and the reason it needs a decision.
  </Option>
  <Option title="Docker only">Slower to start.</Option>
</Compare>

<Table sortable>
| Step | What it does | Time |
| --- | --- | --- |
| Provision | Checks the project first, then makes the machine and installs the CLI of the agent the run is about to spawn | 1.2 s |
| Checkout | A worktree of the project's repository | 900 ms |
| Spawn | `claude -p` reading its prompt from stdin | n/a |
</Table>

<Chart title="Cost per call" unit="$">
| Package | Cost |
| --- | --- |
| apps/server/orchestrator | 0.0012 |
| apps/server/routes | 0.0031 |
| packages/sandbox/docker | 0.0008 |
| packages/core/model-providers | 0.0042 |
</Chart>

<Chart kind="line" title="Runs and failures a day">
| Day | Runs | Failures |
| --- | --- | --- |
| Mon | 1,200 | 12 |
| Tue | 1,850 | n/a |
| Wed | 2,400 | 31 |
</Chart>

<Chart title="Not a chart: mixed units">
| Driver | Boot |
| --- | --- |
| Local | 900 ms |
| Docker | 6.4 s |
</Chart>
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
        for answer in [CODE_ANSWER, DATA_ANSWER, DATA_HARD_ANSWER] {
            let read = bento_view::parse(block(answer)).unwrap();
            assert!(read.notes.is_empty(), "{:?}", read.notes);
        }
    }
}

pub const PICTURE_QUESTION: &str = "What does the board look like with the new header?";

pub const PICTURE_SRC: &str = "docs/screenshots/board-header.png";

pub const PICTURE_ANSWER: &str = r#"The header is in. I ran the app and saved what it draws.

```view
<Card title="The board, after">
<Image src="docs/screenshots/board-header.png" alt="Three lanes under the new header, with the project switcher on the left" />
</Card>

<Callout tone="info" title="One thing differs from the mockup">
The lane counts sit beside the lane names, not under them. There was no room at the narrowest width.
</Callout>
```
"#;

pub const STATE_QUESTION: &str = "What would a day of runs cost us on each driver?";

/// A view a person can change: controls, values worked out from them, and a table to narrow.
pub const STATE_ANSWER: &str = r#"It depends on how many runs you start and whether the image is warm. Move the controls to see.

```view
<State runs={40} cold={false} driver="Docker" />

<Card title="A day of runs">
  <Slider bind="runs" min={10} max={200} step={10} label="Runs a day" />
  <Select bind="driver" options="Docker, Local process" label="Driver" />
  <Show when={driver == 'Docker'}>
    <Toggle bind="cold" label="Pull the image first" />
  </Show>

  <Stat label="Boot time a run" value={driver == 'Docker' ? (cold ? '48 s' : '6.4 s') : '0.3 s'} />
  <Stat label="Waiting a day" value={round(runs * (driver == 'Docker' ? (cold ? 48 : 6.4) : 0.3) / 60, 1) + ' min'} tone={driver == 'Docker' && cold ? 'warning' : 'success'} />
  <Stat label="Memory held" value={driver == 'Docker' ? '410 MB' : '35 MB'} />
</Card>

<Show when={driver == 'Docker' && cold}>
  <Callout tone="warning" title="A cold image costs the most">
    Pulling the image is most of the wait. Keeping one warm machine removes it.
  </Callout>
</Show>

<Table sortable filter>
| Step | Driver | Time |
| --- | --- | --- |
| Pull the image | Docker | 41 s |
| Start the container | Docker | 5.2 s |
| Install the agent | Docker | 1.2 s |
| Start the process | Local process | 0.3 s |
| Check out the branch | Both | 0.9 s |
</Table>
```"#;
