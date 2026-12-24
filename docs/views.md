# Views

A view is a fenced `view` block in your reply. Bento draws its tags as cards, tabs, tables, charts and diagrams. Everything between tags is Markdown.

Use one when an answer has a shape that prose hides: a flow, a structure, a comparison, numbers, a walk through several files. Keep short and conversational answers as plain text. Say the answer in a sentence first, then draw. One view per reply is usually enough.

## Rules

- Tags are written exactly as below, with a capital letter, and every tag is closed. `<Stat ... />` closes itself.
- Only these tags exist. No HTML, no scripts, no styles.
- Attribute values go in double quotes. A flag such as `recommended` has no value.
- `Tab`, `Step`, `Key`, `Option`, `Event` and `Choice` go directly inside their parent.
- Never put a code fence inside a view: it ends the view early. Code goes in `Code`, where the text is kept as written, as it is in `Diff`, `Tree` and `Diagram`.
- Paths are relative to the repository.

## Layout

```view
<Columns>
  <Card title="Before">One request per row.</Card>
  <Card title="After">One request per page.</Card>
</Columns>

<Tabs>
  <Tab label="Docker">Runs in a container.</Tab>
  <Tab label="Local">Runs as a process.</Tab>
</Tabs>

<Details summary="Why it is slow">Hidden until opened. Add `open` to start open.</Details>

<Callout tone="warning" title="Do not add a second path">Tones: neutral, info, success, warning, danger.</Callout>
```

`<Grid columns="3">` lays its children out in 1 to 4 columns.

## Facts

```view
<Stat label="Restarts" value="3" hint="Before the planner is told" tone="info" />
<Stat label="Idle reap" value="5 days" />

<Badge tone="success">Not billed</Badge> <Badge>Up to 3 restarts</Badge>

<Keys>
  <Key label="Setting">`BENTO_SANDBOX_DRIVER`</Key>
  <Key label="Default">docker</Key>
</Keys>
```

## Code

```view
<Steps>
  <Step title="The helper decides">
    A miss is a 404.
    <Code file="apps/server/src/access.ts" lines="88-94">
export async function getAccessibleRun(ctx, c, id) {
  return run ?? null;
}
    </Code>
  </Step>
  <Step title="The route calls it">
    <Diff file="apps/server/src/routes/runs.ts">
@@ -41,2 +41,2 @@
-const run = await db.query.agentRuns.findFirst();
+const run = await getAccessibleRun(ctx, c, id);
    </Diff>
  </Step>
</Steps>

<Tree title="What changed">
apps/server/src
  access.ts
  routes
    runs.ts  the fix
</Tree>
```

`Code` takes `file`, `lines`, `lang` and `title`. In a `Tree`, indent by two spaces, and put a note after two spaces.

## Data

A `Table` and a `Chart` hold a Markdown table. In a chart the first column names each point and every other column is numbers in one unit (not `1.2 s` beside `900 ms`), with at most 6 such columns and 60 rows. Anything else is shown as a table.

```view
<Table sortable>
| Driver | Boot | Memory |
| --- | ---: | ---: |
| Local process | 0.8 s | 120 MB |
| Docker | 6.4 s | 410 MB |
</Table>

<Chart kind="bar" title="Seconds to the first line" unit="s">
| Driver | Seconds |
| --- | --- |
| Local process | 0.8 |
| Docker | 6.4 |
</Chart>

<Diagram title="Where a machine comes from">
flowchart LR
  Run --> Pick{Driver}
  Pick --> Docker
  Pick --> Local
</Diagram>
```

`kind` is `bar` or `line`. A `Diagram` holds Mermaid.

An `Image` shows a picture you saved in the work: a PNG, JPEG, GIF or WebP, by its path in the repository. Say what it shows in `alt`.

```view
<Image src="docs/screenshots/board.png" alt="The board with the new header" />
```

## Decisions and history

```view
<Compare>
  <Option title="Local process" recommended>Starts in under a second.</Option>
  <Option title="Docker">Isolated, but slower to start.</Option>
</Compare>

<Timeline>
  <Event when="Dec 12" title="Docker only">Every run needed a container.</Event>
  <Event when="Dec 19">Local process added.</Event>
</Timeline>
```

## Things to press

```view
<Open file="apps/server/src/access.ts" line="88">The helper</Open>

<Copy label="Run the test">
pnpm test -- --test-name-pattern "access"
</Copy>

<Choices>
  <Choice>Keep it a constant</Choice>
  <Choice>Make it a setting</Choice>
</Choices>
```

`Open` shows a file of the repository beside the conversation, at `line` if you give one. `Copy` shows text and copies it. Pressing a `Choice` sends its words to you as the person's next message, so end a reply with `Choices` only when you need a decision, with two to four short answers.

## Things to change

Use these when the answer depends on a number or a choice the person may want to try, such as a cost at different sizes. A plain answer does not need them.

```view
<State runs={40} cold={false} driver="Docker" />

<Slider bind="runs" min={10} max={200} step={10} label="Runs a day" />
<Select bind="driver" options="Docker, Local process" label="Driver" />
<Toggle bind="cold" label="Pull the image first" />

<Stat label="Waiting a day" value={round(runs * (cold ? 48 : 6.4) / 60, 1) + ' min'} />

<Show when={driver == 'Docker' && cold}>
  <Callout tone="warning">Pulling the image is most of the wait.</Callout>
</Show>
```

`State` names each value and what it starts as: a number, `true` or `false`, or words in quotes. A `Slider` changes a number, a `Toggle` a `true` or `false`, a `Select` one of its `options` (an option that is a number sets a number). Each names its value with `bind`.

An attribute in braces is worked out from those values, again each time one changes: `value={runs * 6}`. It can use `+ - * / %`, comparisons, `&&`, `||`, `!`, `a ? b : c`, words in single quotes, and `round`, `floor`, `ceil`, `abs`, `min` and `max`. `round(x, 1)` keeps one decimal. `+` joins words to a number. Only attributes are worked out, never the text between tags, so put a number that changes in a `Stat`. `Show` draws what is inside it only while `when` is true.

`<Table filter>` puts a field over the table that narrows it to the rows holding what is typed.

On GitHub a view is shown as it starts, with no controls.
