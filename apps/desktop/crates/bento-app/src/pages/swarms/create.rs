//! New swarm, like the console's composer: one goal, which names the swarm,
//! with workers and limits on the toolbar. The agents are the install's own
//! Swarm Planner and Swarm Worker.

use bento_client::NewSwarm;
use rune::{El, KeyEvent, TextEdit, Tx, col, row, spacer};
use rune_kit::{Button, ButtonVariant, Kit, TextArea, TextInput};

use super::Msg;
use crate::data;
use crate::icons;
use crate::screens::new_card::{composer, question, screen};
use crate::state::State;
use crate::theme::{Tokens, label, mono};

pub struct Form {
    goal: TextEdit,
    /// Empty names the swarm from its goal.
    name: TextEdit,
    budget: TextEdit,
    time_limit: TextEdit,
    workers: u32,
    limits: bool,
    busy: bool,
    error: Option<String>,
}

impl Form {
    pub fn new() -> Form {
        let mut goal = TextEdit::new("");
        goal.focused = true;
        Form { goal, name: TextEdit::new(""), budget: TextEdit::new(""), time_limit: TextEdit::new(""), workers: 2, limits: false, busy: false, error: None }
    }

    pub fn with_goal(goal: &str, limits: bool) -> Form {
        Form { goal: TextEdit::new(goal), limits, ..Form::new() }
    }
}

impl Form {
    pub fn busy(&self) -> bool {
        self.busy
    }
}

const MAX_WORKERS: u32 = 8;

/// A name from the goal's first sentence, five words at most, as the console suggests one.
pub fn name_from_goal(goal: &str) -> String {
    let line = goal.lines().map(|l| l.trim().trim_start_matches(['#', '>', '*', '+', '-', '.', ' '])).find(|l| !l.is_empty()).unwrap_or("");
    let sentence = line.split(['.', '!', '?', ';', ':']).next().unwrap_or("");
    const TRAILING: [&str; 10] = ["a", "an", "and", "for", "in", "of", "on", "the", "to", "with"];
    let mut words: Vec<&str> = sentence.split_whitespace().take(5).collect();
    while words.len() > 1 && words.last().is_some_and(|w| TRAILING.contains(&w.to_lowercase().as_str())) {
        words.pop();
    }
    words.join(" ")
}

/// None for an empty field, Some(Err) for one that is not a positive number.
fn parse<T: std::str::FromStr + PartialOrd + Default>(text: &str) -> Option<Result<T, ()>> {
    let text = text.trim().trim_start_matches('$');
    if text.is_empty() {
        return None;
    }
    Some(text.parse::<T>().ok().filter(|v| *v > T::default()).ok_or(()))
}

pub fn open(s: &mut State) {
    s.swarms.creating = Some(Form::new());
}

pub fn submit(s: &mut State) {
    let Some(project) = s.project.clone() else { return };
    let (desk, conn) = s.desk_and_conn();
    let Some(form) = desk.swarms.creating.as_mut() else { return };
    let goal = form.goal.text.trim().to_owned();
    if goal.is_empty() || form.busy {
        return;
    }
    let budget = match parse::<f64>(&form.budget.text) {
        Some(Err(())) => {
            form.limits = true;
            return form.error = Some("Budget (USD): enter an amount above zero, or leave it empty for no cap.".into());
        }
        other => other.and_then(Result::ok),
    };
    let time_limit = match parse::<u32>(&form.time_limit.text) {
        Some(Err(())) => {
            form.limits = true;
            return form.error = Some("Time limit (minutes): enter whole minutes, or leave it empty for no limit.".into());
        }
        other => other.and_then(Result::ok),
    };
    let name = match form.name.text.trim() {
        "" => name_from_goal(&goal),
        n => n.to_owned(),
    };
    let input = NewSwarm {
        project_id: project,
        title: name,
        goal,
        planner_profile_id: None,
        worker_profile_id: None,
        deliverable: "code",
        max_workers: form.workers,
        budget_usd: budget,
        time_limit_min: time_limit,
    };
    form.error = None;
    form.busy = conn.spawn(move |c| {
        let result = c.create_swarm(&input).map(|sw| sw.id).map_err(data::err);
        if result.is_ok() {
            crate::telemetry::capture("swarm_created", serde_json::json!({ "max_workers": input.max_workers, "budget": input.budget_usd.is_some(), "time_limit": input.time_limit_min.is_some() }));
        }
        Msg::Created(result)
    });
}

pub fn created(s: &mut State, result: Result<String, String>) {
    match result {
        Ok(id) => {
            s.swarms.creating = None;
            super::open_swarm(s, &id);
        }
        Err(e) => {
            if let Some(form) = s.swarms.creating.as_mut() {
                form.busy = false;
                form.error = Some(e);
            }
        }
    }
}

fn form(s: &mut State) -> &mut Form {
    s.swarms.creating.as_mut().expect("the composer is open")
}

pub fn close(s: &mut State) {
    if s.swarms.creating.as_ref().is_some_and(|f| !f.busy) {
        s.swarms.creating = None;
    }
}

fn escape(s: &mut State, ev: &KeyEvent, _: &mut Tx) -> bool {
    if ev.key != rune::Key::Escape || super::alone(s) {
        return false;
    }
    close(s);
    true
}

pub fn view(s: &State, t: &Tokens, k: &Kit) -> El {
    let Some(f) = &s.swarms.creating else { return rune::el() };
    let go = |s: &mut State, _: &mut Tx| submit(s);
    let goal = TextArea::new(&f.goal)
        .label("What should the swarm build?")
        .placeholder("Migrate from JavaScript to TypeScript")
        .plain()
        .width(None)
        .auto_grow(3, 12)
        .disabled(f.busy)
        .on_edit(|s: &mut State| &mut form(s).goal)
        .on_submit(go)
        .on_key(escape)
        .build(k)
        .key("new-swarm-goal");
    let step = |name: &str, delta: i32, enabled: bool| {
        Button::new(name)
            .variant(ButtonVariant::Ghost)
            .disabled(!enabled || f.busy)
            .on_press(move |s: &mut State| {
                let f = form(s);
                f.workers = (f.workers as i32 + delta).clamp(1, MAX_WORKERS as i32) as u32;
            })
            .build(k)
    };
    let workers = row()
        .key("new-swarm-workers")
        .h(30.0)
        .pl(10.0)
        .gap(2.0)
        .radius(8.0)
        .center_y()
        .border(1.0, t.line)
        .child(label("Workers", 12.0, 500.0, t.faint).mr(4.0))
        .child(step("−", -1, f.workers > 1).key("fewer-workers"))
        .child(mono(f.workers.to_string(), 12.5, t.text).key("workers"))
        .child(step("+", 1, f.workers < MAX_WORKERS).key("more-workers"));
    let limits = Button::new(if f.limits { "Hide options" } else { "Options" })
        .rolling("new-swarm-limits-label")
        .variant(ButtonVariant::Ghost)
        .disabled(f.busy)
        .on_press(|s: &mut State| form(s).limits = !form(s).limits)
        .build(k)
        .key("new-swarm-limits");
    let ready = !f.goal.text.trim().is_empty() && !f.busy;
    let controls = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(workers)
        .child(limits)
        .child(spacer())
        .child(icons::send("Create swarm", t, ready.then_some(go)).key("new-swarm-create"));
    let mut card = composer("new-swarm-composer", t).child(goal);
    if f.limits {
        let small = |title: &str, placeholder: &str, field: fn(&mut State) -> &mut TextEdit, edit: &TextEdit, key: &str, width: f32| {
            row().gap(8.0).center_y().child(label(title.to_owned(), 12.0, 500.0, t.faint)).child(
                TextInput::new(edit)
                    .label(title)
                    .placeholder(placeholder)
                    .width(Some(width))
                    .disabled(f.busy)
                    .on_edit(field)
                    .on_submit(go)
                    .build(k)
                    .key(key.to_owned()),
            )
        };
        card = card.child(
            row()
                .key("new-swarm-limit-fields")
                .w_full()
                .gap(16.0)
                .center_y()
                .flex_wrap()
                .child(small("Name", "From the goal", |s| &mut form(s).name, &f.name, "new-swarm-name", 220.0))
                .child(small("Budget (USD)", "No cap", |s| &mut form(s).budget, &f.budget, "new-swarm-budget", 120.0))
                .child(small("Time limit (min)", "No limit", |s| &mut form(s).time_limit, &f.time_limit, "new-swarm-time", 120.0)),
        );
    }
    card = card.child(controls);
    let mut column = col().w_full().max_w(680.0).gap(18.0).child(question("What should the swarm build?", "new-swarm-question", t)).child(card);
    if let Some(e) = &f.error {
        column = column.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("new-swarm-error"));
    }
    column = column.child(row().w_full().justify_end().child(crate::screens::parts::send_hint(f.busy.then_some("Creating the swarm…"), t)));
    screen("new-swarm", column)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_come_from_the_goal_and_numbers_are_checked() {
        assert_eq!(name_from_goal("- Page the run events route with a cursor. Then the console."), "Page the run events route");
        assert_eq!(name_from_goal("\n\nFix it!"), "Fix it");
        assert_eq!(name_from_goal("Add Redis caching to the board route."), "Add Redis caching");
        assert_eq!(parse::<f64>(" $5 "), Some(Ok(5.0)));
        assert_eq!(parse::<f64>("0"), Some(Err(())));
        assert_eq!(parse::<u32>("ten"), Some(Err(())));
        assert_eq!(parse::<u32>(""), None);
    }
}
