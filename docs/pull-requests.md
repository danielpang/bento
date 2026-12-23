<h1 align="center">Pull requests</h1>

Agents commit in the sandbox. GitHub publication is a separate server-side step.

## Opening a pull request

A session's agent opens its pull request itself when you ask it to. The **Create PR** button publishes the current commits at any time. Either way the server pushes the branch and opens or updates one pull request per repository with commits.

A new card starts from the repository's configured base branch, not whichever branch is checked out on the host. Worktree-based sandboxes fetch `origin/<base>` before creating the branch. Repositories without an origin use the local base branch. Your own local base branch is never moved. If the fetch fails and the repository has a local copy of the base branch, the card starts from the last fetched copy and its conversation says it may be behind. Without a local copy, setup stops with an error instead of inheriting unrelated commits. Existing card worktrees retain their commits and unfinished work.

The base branch is set when a repository is added, in the app. Left blank, Bento reads it from the checkout: what `origin/HEAD` points at, then `main` or `master`, then the branch that is checked out. Change it later beside the repository's setup and test commands; clearing it reads the checkout's default again.

Bento pushes nothing in between. The agent runs the same step again to push later commits, so a pull request changes only when the agent or you ask. Every update goes to the pull request the branch already has. Once that pull request is merged, the branch is finished: nothing more is pushed to it and no second pull request is opened, and once every pull request on the branch has merged, the next run starts a new branch from the base.

Open pull requests are listed by repository. Untouched repositories are skipped.

## Idle cards

A card that nobody has run, moved, or changed for five days gives its sandbox back. Nothing on it is lost: only the container goes, and the card's worktree stays on your computer as it is. Finished and cancelled cards release their sandbox when they finish.

## Swarm pull requests

A swarm opens no pull request by itself. Its branches are pushed to GitHub as work lands, and you publish from the swarm's header when you choose, even before the swarm finishes: **Open pull request** opens one of the swarm's branch (a draft until the swarm is done), and **Open one per task** opens one per committed task, each against the task committed before it. Clicking again finishes a publish that was cut off and updates the same pull requests. See [Swarms](./swarms.md).

## Agent notes in pull requests

Notes an agent writes under `docs/bento/` are working files. Before publication, Bento removes them from the branch tip. The PR diff contains code changes only. Files remain in git history.

You can keep the notes under **Settings, GitHub**.

## Push and attribution

The server pushes the changes; agents do not receive push credentials. Publishing rejects protected branches (`main`, `master`, `trunk`, `develop`).

Commit author is configured under **Settings, GitHub**. Defaults to `Bento Agent <no-reply@usebento.ai>` if no values are set.

## GitHub connection

Save a personal access token under **Settings, GitHub**, or set `GITHUB_TOKEN` in the environment of a server you start with `bento serve`. It needs Contents and Pull requests write on the target repositories.

Without one, agents commit locally, and the transcript says GitHub is not connected.
