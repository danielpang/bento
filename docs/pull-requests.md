<h1 align="center">Pull requests</h1>

Agents commit in the sandbox. GitHub publication is a separate server-side step.

## Opening a pull request

**Create a pull request** is on for every stage unless you turn it off, including the stages a new project starts with and any stage you add. After a successful run, the server pushes the feature branch and opens or updates one pull request per repository with commits. All stages on a card share one branch. A stage that only wrote its own notes, such as engineering requirements, has nothing for a reviewer yet, so the pull request opens when a stage commits code.

A new card starts from the repository's configured base branch, not whichever branch is checked out on the host. Worktree-based sandboxes fetch `origin/<base>` before creating the branch. Repositories without an origin use the local base branch. Your own local base branch is never moved. If the fetch fails and the repository has a local copy of the base branch, the card starts from the last fetched copy and its conversation says it may be behind. Without a local copy, setup stops with an error instead of inheriting unrelated commits. Existing card worktrees retain their commits and unfinished work.

The base branch is set when a repository is added, in the console (or the Mac app) or the terminal. Left blank, Bento reads it from the checkout: what `origin/HEAD` points at, then `main` or `master`, then the branch that is checked out. A GitHub repository uses its GitHub default. Change it later beside the repository's setup and test commands; clearing it reads the checkout's default again.

The **Create PR** button in the card drawer publishes current commits without waiting for the stage to complete.

Bento pushes nothing in between. A session's agent opens its pull request itself, and runs the same step again to push later commits to it, so a pull request changes only when the agent or you ask. On the board, a stage with **Create a pull request** on updates the card's pull request each time one of its runs succeeds, and **Create PR** updates it at any time. Every one of these updates the pull request the branch already has. Once that pull request is merged, the branch is finished: nothing more is pushed to it and no second pull request is opened, and once every pull request on the branch has merged, the card's next run starts a new branch from the base.

The card lists open pull requests by repository. Multi-repo cards require a PR in each repo for completion gates (`checks_pass`, `pr_comments_resolved`). Untouched repositories are skipped. Turn the flag off on a stage (an investigation stage, say) to keep its work in the worktree only.

## Idle cards

A card on the board that nobody has run, moved, or changed for five days gives its sandbox back, so it stops counting against storage and the sprite allowance. Nothing on it is lost. On a hosted sandbox, Bento first commits any files the agent left uncommitted (as "Save uncommitted work before Bento released this card's idle sandbox"), then pushes the card's branch to GitHub, stage notes included, without opening a pull request. The next run on the card starts a new sandbox from that branch. A later publish replaces the branch with the stage notes taken out, as usual. If the branch cannot be pushed (no GitHub connection, a repository without a GitHub remote, or someone else pushed to the branch), the sandbox is kept. With Docker or a local checkout, only the container goes: the card's worktree stays on your computer as it is. Finished and cancelled cards release their sandbox when they finish, as before.

## Swarm pull requests

A swarm opens no pull request by itself. Its branches are pushed to GitHub as work lands, and you publish from the swarm's header when you choose, even before the swarm finishes: **Open pull request** opens one of the swarm's branch (a draft until the swarm is done), and **Open one per task** opens one per committed task, each against the task committed before it. Clicking again finishes a publish that was cut off and updates the same pull requests. See [Swarms](./swarms.md).

## Stage artifacts in pull requests

Stages write summaries under `docs/bento/` for downstream stages. Before publication, Bento removes these files from the branch tip. The PR diff contains code changes only. Files remain in git history.

You can keep the artifacts under **Settings, GitHub**. On shared servers, the setting is organization-scoped (owner or admin). Local installs store it with machine settings.

## Push and attribution

The server pushes the changes; agents do not receive push credentials. Publishing rejects protected branches (`main`, `master`, `trunk`, `develop`).

Commit author is configured under **Settings, GitHub**. Defaults to `Bento Agent <no-reply@usebento.ai>` if no values are set.

## GitHub connection

You can connect to Github with the following options:

**Personal access token** (local and self-hosted): set `GITHUB_TOKEN` under **Settings, GitHub** or in `.env`. Requires Contents and Pull requests write on target repositories.

**GitHub App** (only on hosted solutions like [usebento.ai](https://usebento.ai)): An organization owner installs the App and selects repositories. Bento stores short-lived installation tokens per organization.

Without either, agents commit locally. The transcript will report Github is not configured.

**Create a Github application with the following values:**


| Setting     | Value                                                                                              |
| ----------- | -------------------------------------------------------------------------------------------------- |
| Where can this GitHub App be installed? | Any account. A private App can only be authorized by members of the account that owns it, and GitHub answers everyone else with a 404 on the sign in page. |
| Setup URL   | `<server URL>/api/github/callback`                                                                 |
| Webhook URL | `<server URL>/api/webhooks/github`                                                                 |
| Permissions | Contents R/W, Pull requests R/W, Checks read, Metadata read                                        |
| Events      | installation, installation repositories, pull request, check run, check suite, pull request review |


Then set the following values as environment variables: `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.