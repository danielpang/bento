//! The swarm's pull requests, and the offer to open them: the console's pull request card
//! (`SwarmPullRequestCard` in SwarmPage.tsx), with the same words and the same rules.

use bento_client::{PublishMode, SwarmPublishOutcome, SwarmDetail, SwarmTask};
use rune::{El, Tx, col, row, spacer};
use rune_kit::{Button, ButtonVariant, Kit};

use super::Publish;
use super::words::{self, SwarmStatus};
use crate::screens::parts;
use crate::state::State;
use crate::theme::{Tokens, label, mono};

/// What the card offers: the sentence, and whether only adding to a stack is left.
#[derive(Debug, PartialEq)]
pub struct Offer {
    pub words: String,
    pub stack_only: bool,
}

/// One task's pull request in a stack.
pub struct Stacked {
    pub title: String,
    pub repo_url: String,
    pub number: u64,
    pub url: Option<String>,
}

/// Only an http or https address is opened, as the console's `externalHttpUrl` rules.
fn web_url(url: Option<&str>) -> Option<String> {
    url.filter(|u| u.starts_with("https://") || u.starts_with("http://")).map(str::to_owned)
}

/// A repository address as a person reads it: owner and name, without the host.
pub fn repo_label(url: &str) -> String {
    let s = url.trim_end_matches('/');
    let s = s.strip_prefix("https://").or_else(|| s.strip_prefix("http://")).unwrap_or(s);
    let s = s.strip_prefix("www.").unwrap_or(s);
    let s = s.strip_prefix("github.com/").unwrap_or(s);
    s.strip_suffix(".git").unwrap_or(s).to_owned()
}

/// Each task's own pull requests, per repository, in the order the tasks are laid out.
pub fn stacked(tasks: &[SwarmTask]) -> Vec<(String, Stacked)> {
    let mut out = Vec::new();
    for task in tasks {
        let Some(prs) = task.flag("pullRequests").and_then(|v| v.as_object()) else { continue };
        for (repo_url, pr) in prs {
            let Some(number) = pr.get("number").and_then(|n| n.as_u64()) else { continue };
            let url = web_url(pr.get("url").and_then(|u| u.as_str()));
            out.push((task.id.clone(), Stacked { title: task.title.clone(), repo_url: repo_url.clone(), number, url }));
        }
    }
    out
}

fn landed(task: &SwarmTask) -> bool {
    task.flag("landedHeads").and_then(|v| v.as_object()).is_some_and(|m| !m.is_empty())
}

pub fn offer(d: &SwarmDetail) -> Option<Offer> {
    if !d.pull_requests.is_empty() {
        return None;
    }
    let committed = if d.landing_summary.total > 0 || d.landing_summary.committed > 0 {
        d.landing_summary.committed as usize
    } else {
        d.landings.iter().filter(|l| l.status == "landed").count()
    };
    if committed == 0 {
        return None;
    }
    let stack = stacked(&d.tasks);
    if !stack.is_empty() {
        let unstacked = d.tasks.iter().filter(|t| landed(t) && !stack.iter().any(|(id, _)| id == &t.id)).count();
        if unstacked == 0 {
            return None;
        }
        let words = if unstacked == 1 {
            "1 task was committed after the stack of pull requests was created.".to_owned()
        } else {
            format!("{unstacked} tasks were committed after the stack of pull requests was created.")
        };
        return Some(Offer { words, stack_only: true });
    }
    if words::status_of(&d.swarm) == SwarmStatus::Done {
        return Some(Offer {
            words: "Every branch is on GitHub. Open the pull requests as one for the swarm, or one per task, stacked in the order the tasks were committed.".to_owned(),
            stack_only: false,
        });
    }
    let count = if committed == 1 { "1 task is".to_owned() } else { format!("{committed} tasks are") };
    Some(Offer {
        words: format!("{count} committed to the swarm's branch. Open pull requests now to keep that work on GitHub if the swarm's sandbox is deleted. One pull request picks up later commits automatically. A stack can be extended later."),
        stack_only: false,
    })
}

fn open(url: String) -> impl Fn(&mut State, &mut Tx) + 'static {
    move |s: &mut State, tx: &mut Tx| {
        if let Err(e) = tx.open_url(&url) {
            s.toast(e.to_string());
        }
    }
}

/// A pull request's name, then its number as the link, the way a card's pull request rows read.
/// The number is a link only when its address is one the app would follow.
fn pr_link(name: String, number: u64, url: Option<String>, key: String, t: &Tokens, k: &Kit) -> El {
    let number_el = match url {
        Some(url) => Button::new(format!("#{number}"))
            .variant(ButtonVariant::Ghost)
            .help(format!("Open pull request #{number} on GitHub"))
            .on_press_tx(open(url))
            .build(k),
        None => label(format!("#{number}"), 12.5, 500.0, t.dim).help("This pull request's address is not a web link, so it is shown without one."),
    };
    row().key(key).gap(2.0).center_y().shrink().child(label(name, 12.5, 500.0, t.text).truncate().shrink()).child(number_el)
}

fn outcome(o: &SwarmPublishOutcome, t: &Tokens, k: &Kit) -> El {
    let mut c = col().key("swarm-publish-outcome").w_full().gap(6.0);
    if !o.pull_requests.is_empty() {
        let mut opened = row().gap(8.0).center_y().flex_wrap().child(label("Opened", 12.5, 400.0, t.dim));
        for (n, pr) in o.pull_requests.iter().enumerate() {
            opened = opened.child(pr_link(pr.name.clone(), pr.pr_number, web_url(pr.url.as_deref()), format!("swarm-opened-{n}"), t, k));
        }
        c = c.child(opened);
    }
    if o.behind {
        c = c.child(label("Missing tasks: the sandbox was lost before they reached GitHub.", 12.5, 400.0, t.gated).wrap());
    }
    for f in &o.failures {
        c = c.child(label(format!("{}: {}", f.name, f.reason), 12.0, 400.0, t.dim).wrap().selectable(true));
    }
    c
}

/// The card, when it has anything to say: a pull request, a stack, what a publish just did, or
/// an offer to open one.
pub fn card(s: &State, d: &SwarmDetail, publish: Option<&Publish>, t: &Tokens, k: &Kit) -> Option<El> {
    let prs = &d.pull_requests;
    let stack = stacked(&d.tasks);
    let done = publish.and_then(|p| p.outcome.as_ref());
    let offer = if done.is_some() { None } else { offer(d) };
    if prs.is_empty() && stack.is_empty() && done.is_none() && offer.is_none() {
        return None;
    }
    let in_flight = publish.and_then(|p| p.in_flight);
    let busy = s.swarms.busy;
    let plural = prs.len() > 1 || (prs.is_empty() && !stack.is_empty());
    let mut head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(label(if plural { "Pull requests" } else { "Pull request" }, 13.0, 600.0, t.text));
    if plural {
        head = head.child(mono((if prs.is_empty() { stack.len() } else { prs.len() }).to_string(), 11.5, t.faint));
    }
    head = head.child(spacer());
    if prs.is_empty() && !stack.is_empty() {
        head = head.child(label("Stacked, each on the one before", 11.5, 400.0, t.faint));
    } else if prs.is_empty() && done.is_none() {
        head = head.child(label("Not opened yet", 11.5, 400.0, t.faint));
    }
    let mut c = col()
        .key("swarm-pull-requests")
        .w_full()
        .padding(12.0)
        .gap(10.0)
        .radius(12.0)
        .fill(t.panel)
        .border(1.0, t.line)
        .child(head);
    if let Some(o) = done {
        c = c.child(outcome(o, t, k));
    }
    for (n, pr) in prs.iter().enumerate() {
        let mut r = row()
            .w_full()
            .gap(10.0)
            .center_y()
            .child(pr_link(repo_label(&pr.repo_url), pr.number, web_url(pr.url.as_deref()), format!("swarm-pr-{n}"), t, k));
        if let Some(branch) = &d.swarm.branch_name {
            r = r.child(mono(branch.clone(), 11.5, t.dim).truncate().shrink());
        }
        c = c.child(r);
    }
    for (n, (_, pr)) in stack.iter().enumerate() {
        let onto = if n > 0 { format!("onto #{}", stack[n - 1].1.number) } else { String::new() };
        c = c.child(
            row()
                .w_full()
                .gap(10.0)
                .center_y()
                .child(mono((n + 1).to_string(), 11.5, t.faint).w(16.0))
                .child(pr_link(pr.title.clone(), pr.number, pr.url.clone(), format!("swarm-stacked-{n}"), t, k).help(pr.repo_url.clone()))
                .child(spacer())
                .child(label(onto, 11.5, 400.0, t.faint)),
        );
    }
    if let Some(o) = &offer {
        if !o.stack_only {
            let title = if words::status_of(&d.swarm) == SwarmStatus::Done { "Ready for review" } else { "Keep the work on GitHub" };
            c = c.child(label(title, 12.5, 600.0, t.text));
        }
        c = c.child(label(o.words.clone(), 12.5, 400.0, t.dim).wrap().key("swarm-publish-offer"));
        let opening = |mode: PublishMode, idle: &str| if in_flight == Some(mode) { "Opening…".to_owned() } else { idle.to_owned() };
        let mut foot = row().gap(8.0).center_y();
        if o.stack_only {
            foot = foot.child(parts::primary(&opening(PublishMode::Stacked, "Add them to the stack"), t, !busy, |s, _| super::publish(s, PublishMode::Stacked)).key("swarm-publish-stacked"));
        } else {
            foot = foot
                .child(parts::primary(&opening(PublishMode::Combined, "Open pull request"), t, !busy, |s, _| super::publish(s, PublishMode::Combined)).key("swarm-publish-combined"))
                .child(
                    Button::new(opening(PublishMode::Stacked, "Open one per task"))
                        .variant(ButtonVariant::Neutral)
                        .disabled(busy)
                        .on_press(|s: &mut State| super::publish(s, PublishMode::Stacked))
                        .build(k)
                        .key("swarm-publish-stacked"),
                );
        }
        c = c.child(foot);
    }
    Some(c)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_repository_reads_as_owner_and_name() {
        assert_eq!(repo_label("https://github.com/acme/bento.git"), "acme/bento");
        assert_eq!(repo_label("https://gitlab.example.com/acme/bento/"), "gitlab.example.com/acme/bento");
    }

    #[test]
    fn only_web_addresses_are_followed() {
        assert_eq!(web_url(Some("javascript:alert(1)")), None);
        assert_eq!(web_url(Some("https://github.com/acme/bento/pull/1")).as_deref(), Some("https://github.com/acme/bento/pull/1"));
    }
}
