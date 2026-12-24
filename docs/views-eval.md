# Measuring how well agents write views

Agents are taught views by a paragraph in their prompt and the reference in [views.md](./views.md). This is how to check that an agent writes views the app can draw.

## The bar

For each tool and model, 90% or more of its views draw exactly as written. A view that draws after something was put right, or that is shown as a code block, does not count.

## Ask

In the desktop app, start a session on each agent you want to measure and ask these, one message each, in a project with real code. Ten views per agent is the least the script judges.

1. How does a request get from the route to the database in this project? Walk me through the files.
2. Compare the two ways we could add caching here, and recommend one.
3. What are the five largest source files, with their line counts?
4. Show me how the main data types relate to each other.
5. What changed in the last ten commits, in order?
6. Explain the slowest test in this repository and what it sets up.
7. What does the build produce, step by step?
8. Which settings does the server read, and what are their defaults?
9. Where would a new endpoint go, and what would I have to touch?
10. Is it safe to delete the oldest module here? What depends on it?
11. Thanks, that helps. (This one should get plain text back.)

## Measure

```bash
DATABASE_URL=postgres://... pnpm --filter @bento/server views:eval 30
```

The number is how many days back to read. The desktop app's database is the Postgres its local server starts, under its data folder. The script prints, for each tool and model: long answers, the share of them that held a view, the views, and how many drew as written. It exits 1 when an agent with ten or more views is under the bar.

The share of long answers that hold a view should sit between 15% and 35%. Under that the prompt is too timid, over it agents are decorating.

## If an agent is under the bar

Read what its views got wrong (ask it to run `check_view`, or paste one into a file and run the command from its prompt). A mistake several agents make is a gap in [views.md](./views.md) or in the reader, not in the agents. To stop teaching views while you look, start Bento with `BENTO_VIEWS=false`.
