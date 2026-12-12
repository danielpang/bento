//! The model a harness runs, picked from a list: the models the catalog lists for that harness
//! (the console's `providersForCli`), searchable, with any model id typed into the search offered
//! as its own row, because model names change faster than the app ships.

use rune::{El, Tx};
use rune_kit::{Combobox, ComboboxOption, ComboboxState, Kit, Select};

use crate::pages::settings::agent_form::{catalog, catalog_for, choices, custom, provider_ids};
use crate::state::State;

/// The rows: the model already chosen when no list holds it, a typed id the list lacks, then
/// every model the harness can run, as the model string it takes.
pub fn options(s: &State, cli: &str, current: &str, typed: &str) -> Vec<ComboboxOption> {
    let mut listed: Vec<ComboboxOption> = Vec::new();
    for p in choices(cli, catalog_for(s, cli), custom(s)) {
        for (id, name) in &p.models {
            let value = p.model(cli, id);
            if listed.iter().any(|o| o.id == value) {
                continue;
            }
            let mut o = ComboboxOption::new(value, *name);
            o.detail = format!("{} · {id}", p.name);
            listed.push(o);
        }
    }
    let mut rows = Vec::new();
    let typed = typed.trim();
    if !typed.is_empty() && !listed.iter().any(|o| o.id == typed) && typed != current {
        // A typed id this harness cannot run is never offered; the reason takes its row.
        let mut o = match refusal(s, cli, typed) {
            Some(reason) => {
                let mut o = ComboboxOption::new(typed, format!("{typed} can't run here"));
                o.detail = reason;
                o.disabled = true;
                o
            }
            None => {
                let mut o = ComboboxOption::new(typed, format!("Use {typed}"));
                o.detail = "A model id this harness understands".into();
                o
            }
        };
        o.id = typed.to_owned();
        rows.push(o);
    }
    if !current.is_empty() && !listed.iter().any(|o| o.id == current) {
        let mut o = ComboboxOption::new(current, current);
        o.detail = "Typed model id".into();
        rows.push(o);
    }
    rows.extend(listed);
    rows
}

/// `MODEL_FAMILIES` in `@bento/core`: the maker a bare model id's name gives away.
const FAMILIES: &[(&[&str], &str)] = &[
    (&["gpt-", "chatgpt-", "codex-"], "openai"),
    (&["claude-"], "anthropic"),
    (&["gemini-", "gemma-"], "google"),
    (&["grok-"], "xai"),
    (&["deepseek-"], "deepseek"),
];

fn family(id: &str) -> Option<(&'static [&'static str], &'static str)> {
    if id.contains('/') {
        return None;
    }
    let o_series = id.len() >= 2 && id.starts_with('o') && id[1..].starts_with(|c: char| c.is_ascii_digit() && c != '0') && id[2..].chars().next().is_none_or(|c| c == '-');
    if o_series {
        return Some((&["o1", "o2", "o3", "o4", "o5", "o6", "o7", "o8", "o9"], "openai"));
    }
    FAMILIES.iter().find(|(prefixes, _)| prefixes.iter().any(|p| id.starts_with(p))).map(|(p, provider)| (*p, *provider))
}

/// `checkAgentPairing`'s "impossible", for a typed id: a model whose maker (by the catalog, or by
/// its family's name for one newer than the catalog) this harness cannot reach, and does not
/// serve under a provider of its own. The server refuses the same pairing on start.
pub fn refusal(s: &State, cli: &str, model: &str) -> Option<String> {
    let reachable = provider_ids(cli);
    if reachable.is_empty() {
        return None;
    }
    let all = catalog(s);
    // The providers this harness reaches: the full catalog stands in until its own list arrives.
    let own: Vec<_> = catalog_for(s, cli).iter().filter(|p| reachable.contains(&p.id.as_str())).collect();
    let maker = if model.contains('/') {
        None
    } else if let Some(p) = all.iter().find(|p| p.id != "ollama" && p.models.iter().any(|m| m.id == model)) {
        Some(p.id.as_str())
    } else {
        family(model).and_then(|(prefixes, maker)| {
            let served = own.iter().any(|p| p.id != "ollama" && p.models.iter().any(|m| prefixes.iter().any(|x| m.id.starts_with(x))));
            (!served).then_some(maker)
        })
    }?;
    if reachable.contains(&maker) || own.iter().any(|p| p.id != "ollama" && p.models.iter().any(|m| m.id == model)) {
        return None;
    }
    let name = |id: &str| all.iter().find(|p| p.id == id).map_or_else(|| id.to_owned(), |p| p.name.clone());
    let names: Vec<String> = reachable.iter().map(|id| name(id)).collect();
    Some(format!("This tool cannot run {} models. It reaches {}.", name(maker), names.join(", ")))
}

/// The picker for one harness's model. `state` is where the popover's search and highlight live.
#[allow(clippy::too_many_arguments)]
pub fn picker(
    key: &str,
    s: &State,
    cli: &str,
    current: &str,
    state: &ComboboxState,
    access: fn(&mut State) -> &mut ComboboxState,
    width: f32,
    disabled: bool,
    choose: impl Fn(&mut State, &str, &mut Tx) + 'static,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let rows = options(s, cli, current, &state.search().text);
    let shown = rows.iter().find(|o| o.id == current).map(|o| o.label.as_str());
    // Drawn like the harness picker beside it; the list opens wider than the trigger.
    let trigger = Select::new::<&str>(format!("{key}-value"), &[])
        .current(shown)
        .placeholder("Choose a model")
        .label("Model")
        .width(width)
        .disabled(disabled)
        .trigger(k);
    let searching = if rows.is_empty() { "Type a model id" } else { "Search models, or type a model id" };
    Combobox::new(key, state, &rows, access)
        .label("Model")
        .current(Some(current))
        .placeholder("Choose a model")
        .search_placeholder(searching)
        .empty_message("No model matches.")
        .trigger(trigger)
        .width(width.max(340.0))
        .max_height(280.0)
        .disabled(disabled)
        .on_choose(choose)
        .build(k, layer)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> State {
        let mut s = State::new();
        crate::fixtures::model_catalog(&mut s);
        s
    }

    fn ids(rows: &[ComboboxOption]) -> Vec<&str> {
        rows.iter().map(|o| o.id.as_str()).collect()
    }

    #[test]
    fn lists_the_models_a_harness_can_run_as_the_string_it_takes() {
        let s = state();
        let rows = options(&s, "claude-code", "claude-sonnet-5", "");
        assert_eq!(ids(&rows), ["claude-sonnet-5", "claude-opus-5", "claude-haiku-5", "z-ai/glm-4.6", "ollama/glm-5.1"]);
        let rows = options(&s, "pi", "anthropic/claude-sonnet-5", "");
        assert_eq!(rows[0].id, "anthropic/claude-sonnet-5");
        assert_eq!(rows[0].detail, "Anthropic · claude-sonnet-5");
    }

    #[test]
    fn offers_a_typed_id_and_keeps_an_unlisted_current_one() {
        let s = state();
        let rows = options(&s, "claude-code", "claude-sonnet-4", "claude-next");
        assert_eq!(&ids(&rows)[..2], ["claude-next", "claude-sonnet-4"]);
        assert_eq!(rows[0].label, "Use claude-next");
        // A typed id the list already holds is not offered twice.
        let rows = options(&s, "claude-code", "claude-sonnet-5", "claude-opus-5");
        assert_eq!(rows.iter().filter(|o| o.id == "claude-opus-5").count(), 1);
    }

    #[test]
    fn a_typed_id_this_harness_cannot_run_is_not_offered() {
        let s = state();
        let rows = options(&s, "claude-code", "claude-sonnet-5", "gpt-6.2");
        assert_eq!(rows[0].id, "gpt-6.2");
        assert!(rows[0].disabled);
        assert_eq!(rows[0].detail, "This tool cannot run OpenAI models. It reaches Anthropic, OpenRouter, Ollama.");
        assert!(refusal(&s, "claude-code", "o5").is_some());
        assert!(refusal(&s, "codex", "claude-sonnet-6").is_some());
        // Its own maker's tool, an unknown family, and a routed slug stay typeable.
        assert!(refusal(&s, "codex", "gpt-7").is_none());
        assert!(refusal(&s, "claude-code", "claude-next-9").is_none());
        assert!(refusal(&s, "claude-code", "kimi-k4").is_none());
        assert!(refusal(&s, "claude-code", "openai/gpt-6.2").is_none());
        assert!(!options(&s, "codex", "gpt-6.3-astra", "gpt-7")[0].disabled);
    }

    #[test]
    fn a_harness_the_catalog_does_not_cover_still_takes_a_typed_id() {
        let s = state();
        assert_eq!(ids(&options(&s, "muse", "muse-spark-1.3", "")), ["muse-spark-1.3"]);
    }
}
