//! A card's pull requests: Create PR, each one's state and link, Fix
//! conflicts and Fix CI, offered as the console's drawer offers them.

use bento_client::{CardPullRequest, Published, PullRequest};
use rune::{El, Tx, col, row, spacer};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};

use super::stop::StopDoes;
use super::{CardState, Msg};
use crate::data::err;
use crate::state::State;
use crate::theme::{Tokens, label};

pub const REPOSITORY_SETUP_MESSAGE: &str = "This project has no repositories, so agents cannot run. Open Repositories in the top bar and add one.";
const NO_BRANCH: &str = "Run an agent on this card first.";
const NO_GITHUB: &str = "Needs a GitHub connection. Save a GitHub token under Settings, GitHub.";
const NO_REMOTE: &str = "This repository has no GitHub remote configured.";
pub const AGENT_WORKING: &str = "An agent is working this card. Publish when it finishes.";
const FIX_CONFLICTS_WORKING: &str = "The agent is still working. You can fix conflicts when it finishes.";
const FIX_CI_WORKING: &str = "The agent is still working. You can fix CI when it finishes.";
const REQUEST_RUNNING: &str = "Another action on this card is still going through. Try again in a moment.";

impl CardState {
    fn finished(&self) -> bool {
        self.detail.as_ref().is_some_and(|d| d.feature.status.is_finished())
    }

    /// Every card offers Create PR, whatever its stage. The button says why
    /// when it cannot be pressed.
    pub fn shows_pull_requests(&self) -> bool {
        self.detail.is_some()
    }

    /// Whether the agent is doing something now. A live session waiting for
    /// the next message has committed its work, so its branch can be
    /// published.
    pub fn agent_working(&self) -> bool {
        self.run_active() && !(self.stop_does() == StopDoes::None && self.turn.interrupt_sent.is_none())
    }

    /// Why Create PR cannot be pressed, in the console's words; None when it can.
    pub fn publish_refusal(&self) -> Option<&'static str> {
        let d = self.detail.as_ref()?;
        if d.feature.branch_name.is_none() {
            Some(NO_BRANCH)
        } else if self.can_publish == Some(false) {
            Some(NO_GITHUB)
        } else if self.agent_working() {
            Some(AGENT_WORKING)
        } else if self.no_repositories() {
            Some(REPOSITORY_SETUP_MESSAGE)
        } else {
            None
        }
    }

    pub(super) fn state_of<'a>(list: &'a [bento_client::PullRequestState], url: &str) -> Option<&'a str> {
        list.iter().find(|p| p.url == url).map(|p| p.state.as_str())
    }
}

/// `help` on hover, or why the button cannot be pressed.
pub fn explained(b: Button, refusal: Option<&str>, help: &str) -> Button {
    b.disabled(refusal.is_some()).help(refusal.unwrap_or(help))
}

/// Why a fix run cannot start now; None when it can. An agent held between
/// turns does not count: the server releases it first.
fn fix_refusal(s: &State, working: &'static str) -> Option<&'static str> {
    if s.card.agent_working() {
        Some(working)
    } else {
        s.busy.then_some(REQUEST_RUNNING)
    }
}

fn create_pr(s: &State, k: &Kit, refusal: Option<&'static str>, key: String) -> El {
    let name = if s.card.publishing { "Creating…" } else { "Create PR" };
    let refusal = refusal.or(s.busy.then_some(REQUEST_RUNNING));
    let b = Button::new(name).variant(ButtonVariant::Neutral).on_press(publish);
    explained(b, refusal, "Push this branch and open a pull request on GitHub").build(k).key(key)
}

/// Create PR beside the other card actions, for a card whose Pull requests
/// section has no row to offer it on.
pub fn create_pr_action(s: &State, k: &Kit) -> Option<El> {
    let rows = s.card.repos.as_ref().is_some_and(|r| !r.is_empty());
    (s.card.shows_pull_requests() && !rows).then(|| create_pr(s, k, s.card.publish_refusal(), "create-pr".into()))
}

pub fn publish(s: &mut State) {
    let Some(feature) = s.card.feature.clone() else { return };
    if s.card.publishing || s.card.publish_refusal().is_some() {
        return;
    }
    s.card.publishing = true;
    s.card.notes.clear();
    s.busy = true;
    s.toast("Creating the pull request. It will show up here shortly.");
    s.conn.spawn(move |c| Msg::Published { result: c.publish_feature(&feature).map_err(err), feature });
}

pub fn published(s: &mut State, feature: &str, result: Result<Published, String>) {
    let p = match result {
        Ok(p) => p,
        Err(e) => {
            s.toast(e);
            return;
        }
    };
    if let Some(note) = publish_toast(&p) {
        s.toast(note);
    }
    if s.card.feature.as_deref() != Some(feature) {
        return;
    }
    s.card.notes = publish_notes(&p);
    // Merge rather than replace: a repository with no new commits is not in this answer.
    if let Some(d) = s.card.detail.as_mut() {
        for pr in &p.published {
            d.pull_requests.retain(|x| x.url != pr.url);
            d.pull_requests.push(PullRequest { name: pr.name.clone(), number: pr.pr_number, url: pr.url.clone() });
        }
    }
    crate::data::refetch_board(s);
    super::load(s);
}

/// What a publish that started something else says, for a toast.
pub fn publish_toast(p: &Published) -> Option<&'static str> {
    if p.rebase_run.is_some() {
        Some("The branch is behind the base branch. A rebase run was started; the pull request will be created when it finishes.")
    } else if p.published.iter().any(|pr| pr.draft == Some(true)) {
        Some("Opened draft pull requests for repositories that could not be rebased automatically. They may have merge conflicts until rebased.")
    } else {
        None
    }
}

/// What a publish that did not simply work says, under the button; true for a failure.
pub fn publish_notes(p: &Published) -> Vec<(String, bool)> {
    if !p.failures.is_empty() {
        p.failures.iter().map(|f| (format!("Could not publish {}: {}", f.name, f.reason), true)).collect()
    } else if p.published.is_empty() {
        vec![("Nothing to publish: the branch has no commits beyond the base branch.".into(), false)]
    } else {
        Vec::new()
    }
}

fn start(s: &mut State, conflicts: bool) {
    let Some(feature) = s.card.feature.clone() else { return };
    s.busy = true;
    s.conn.spawn(move |c| {
        let (result, note) = if conflicts {
            (c.resolve_conflicts(&feature), "Fixing conflicts. The stage agent rebases the branch, and the pull request updates when it finishes.")
        } else {
            (c.fix_ci_tests(&feature), "Fixing CI. The stage agent will commit fixes, and the pull request updates when it finishes.")
        };
        Msg::Started { result: result.map(drop).map_err(err), note, feature }
    });
}

fn chip(text: &str, color: rune::color::Color, t: &Tokens) -> El {
    label(text.to_owned(), 11.0, 500.0, color).px(8.0).py(2.0).radius(9.0).border(1.0, t.line)
}

struct RowSpec<'a> {
    name: &'a str,
    repo_url: Option<&'a str>,
    pr: Option<(u64, &'a str)>,
    branch: Option<&'a str>,
    live: bool,
}

fn pr_row(s: &State, r: RowSpec, n: usize, t: &Tokens, k: &Kit) -> El {
    let c = &s.card;
    let finished = c.finished();
    let url = r.pr.map(|(_, u)| u);
    let state = url.and_then(|u| CardState::state_of(&c.ended, u));
    let open = r.live && !matches!(state, Some("merged" | "closed"));
    let conflicted = open && url.is_some_and(|u| CardState::state_of(&c.merge, u) == Some("conflicted"));
    let ci_failed = open && url.is_some_and(|u| CardState::state_of(&c.checks, u) == Some("failed"));
    let mut line = row().key(format!("pr-row-{n}")).w_full().gap(8.0).center_y().flex_wrap().child(label(r.name.to_owned(), 12.5, 500.0, t.text));
    if let Some(b) = r.branch {
        line = line.child(label(b.to_owned(), 11.5, 400.0, t.faint).truncate().shrink());
    }
    if let Some((number, url)) = r.pr {
        let url = url.to_owned();
        let open = Button::new(format!("#{number}"))
            .variant(ButtonVariant::Ghost)
            .help(format!("Open pull request #{number} in {} on GitHub", r.name))
            .on_press(move |s: &mut State, tx: &mut Tx| {
                if let Err(e) = tx.open_url(&url) {
                    s.toast(e.to_string());
                }
            });
        let link = open.build(k).key(format!("pr-open-{n}"));
        line = line.child(if state == Some("merged") {
            row().gap(8.0).center_y().child(crate::icons::merged(t)).child(link)
        } else {
            link
        });
    }
    if conflicted {
        line = line.child(chip("Merge conflict", t.failed, t));
    }
    if ci_failed {
        line = line.child(chip("CI failing", t.failed, t));
    }
    line = match state {
        Some("open") if !r.live => line.child(chip("Open", t.running, t)),
        Some("closed") => line.child(chip("Closed", t.faint, t)),
        _ => line,
    };
    if r.pr.is_none() && r.live {
        line = line.child(label("No pull request yet", 11.5, 400.0, t.faint));
    }
    line = line.child(spacer());
    // A repository with no pull request offers Create PR on its own row. One
    // with no remote says why it cannot.
    if r.pr.is_none() && r.live {
        if r.repo_url.is_none() && c.detail.as_ref().is_some_and(|d| d.feature.branch_name.is_some()) {
            line = line.child(label(NO_REMOTE, 11.5, 400.0, t.faint).wrap().shrink());
        } else {
            line = line.child(create_pr(s, k, c.publish_refusal(), format!("pr-create-{n}")));
        }
    }
    if conflicted && !finished {
        let b = Button::new("Fix conflicts").variant(ButtonVariant::Neutral).control_size(ControlSize::Small).on_press(|s: &mut State| start(s, true));
        let help = "The stage agent rebases the branch onto the latest base branch and resolves the conflicts.";
        line = line.child(explained(b, fix_refusal(s, FIX_CONFLICTS_WORKING), help).build(k).key(format!("pr-fix-conflicts-{n}")));
    }
    if ci_failed && !finished {
        let b = Button::new("Fix CI").variant(ButtonVariant::Neutral).control_size(ControlSize::Small).on_press(|s: &mut State| start(s, false));
        let help = "The stage agent fixes the failing CI checks and commits the result.";
        line = line.child(explained(b, fix_refusal(s, FIX_CI_WORKING), help).build(k).key(format!("pr-fix-ci-{n}")));
    }
    line
}

/// The sentence above the rows when CI fails on a live pull request. A merge
/// conflict needs none: the row's pill and Fix conflicts say it.
fn warnings(s: &State, t: &Tokens) -> Vec<El> {
    let c = &s.card;
    let Some(d) = c.detail.as_ref() else { return Vec::new() };
    if c.finished() {
        return Vec::new();
    }
    let failing = d.pull_requests.iter().filter(|pr| {
        !matches!(CardState::state_of(&c.ended, &pr.url), Some("merged" | "closed"))
            && CardState::state_of(&c.checks, &pr.url) == Some("failed")
    }).count();
    let mut out = Vec::new();
    if failing > 0 {
        let which = if failing == 1 { "CI checks are failing on this card's pull request." } else { "CI checks are failing on some of this card's pull requests." };
        out.push(label(format!("{which} Use Fix CI on the row below."), 12.0, 400.0, t.failed).wrap().key("pr-warn-ci"));
    }
    out
}

pub fn panel(s: &State, t: &Tokens, k: &Kit) -> Option<El> {
    let c = &s.card;
    let d = c.detail.as_ref()?;
    let show = c.shows_pull_requests();
    let listed: Vec<&CardPullRequest> = d.pull_request_history.iter().filter(|pr| !show || !pr.current).collect();
    if !show && listed.is_empty() && d.pull_requests.is_empty() {
        return None;
    }
    let mut p = col().key("pull-requests").w_full().gap(8.0).pb(8.0).child(label("Pull requests", 11.0, 500.0, t.faint));
    if show {
        for w in warnings(s, t) {
            p = p.child(w);
        }
    }
    let mut n = 0;
    let mut next = || {
        n += 1;
        n - 1
    };
    if show {
        if c.no_repositories() {
            p = p.child(label(REPOSITORY_SETUP_MESSAGE, 12.0, 400.0, t.dim).wrap());
        }
        for repo in c.repos.as_deref().unwrap_or_default().iter().filter(|repo| !d.pull_requests.iter().any(|pr| pr.name == repo.name)) {
            let spec = RowSpec { name: &repo.name, repo_url: repo.repo_url.as_deref(), pr: None, branch: None, live: true };
            p = p.child(pr_row(s, spec, next(), t, k));
        }
    }
    for pr in d.pull_requests.iter().filter(|pr| show || !listed.iter().any(|row| row.url == pr.url)) {
        let spec = RowSpec { name: &pr.name, repo_url: Some(&pr.url), pr: Some((pr.number, &pr.url)), branch: None, live: show };
        p = p.child(pr_row(s, spec, next(), t, k));
    }
    for pr in listed {
        let spec = RowSpec { name: &pr.name, repo_url: Some(&pr.url), pr: Some((pr.number, &pr.url)), branch: (!pr.current).then_some(pr.branch.as_str()), live: false };
        p = p.child(pr_row(s, spec, next(), t, k));
    }
    if show && let Some(r) = c.publish_refusal().filter(|_| d.pull_requests.is_empty() && !c.no_repositories()) {
        p = p.child(label(r, 12.0, 400.0, t.faint).wrap().key("publish-refusal"));
    }
    for (i, (text, failed)) in c.notes.iter().enumerate() {
        p = p.child(label(text.clone(), 12.0, 400.0, if *failed { t.failed } else { t.dim }).wrap().selectable(true).key(format!("publish-note-{i}")));
    }
    Some(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fix_is_refused_only_while_the_agent_is_mid_turn() {
        let refusal = |name: &str| {
            let mut s = State::new();
            let (_, scene) = super::super::SCENES.iter().find(|(n, _)| *n == name).expect("the scene");
            scene(&mut s);
            fix_refusal(&s, FIX_CONFLICTS_WORKING)
        };
        assert_eq!(refusal("card/pull-requests-working"), Some(FIX_CONFLICTS_WORKING));
        assert_eq!(refusal("card/pull-requests-waiting"), None, "an agent held between turns lets go first");
        assert_eq!(refusal("card/pull-requests"), None);
    }
}
