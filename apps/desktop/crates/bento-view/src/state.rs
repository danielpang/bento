//! A view's state: the values its `State` declares, which its controls change and its
//! expressions read. Settling a view works every expression out against them.

use crate::catalog::{Kind, Tag};
use crate::expr::{self, Val};
use crate::tree::{Body, Element, Node, Value, View};

/// The values of one view, by name, in the order they were declared.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Values(Vec<(String, Val)>);

impl Values {
    pub fn get(&self, name: &str) -> Option<&Val> {
        self.0.iter().find(|(n, _)| n == name).map(|(_, v)| v)
    }

    /// Changes a value the view has. A name it does not have is not added.
    pub fn set(&mut self, name: &str, value: Val) {
        if let Some((_, held)) = self.0.iter_mut().find(|(n, _)| n == name) {
            *held = value;
        }
    }

    fn declare(&mut self, name: &str, value: Val) {
        if self.get(name).is_none() {
            self.0.push((name.to_owned(), value));
        }
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

fn each<'a>(nodes: &'a [Node], see: &mut impl FnMut(&'a Element)) {
    for node in nodes {
        if let Node::Element(e) = node {
            see(e);
            each(e.children(), see);
        }
    }
}

/// What a `Select` offers, as written between commas.
pub fn options(e: &Element) -> Vec<&str> {
    let all = e.text("options").unwrap_or_default().split(',').map(str::trim);
    all.filter(|option| !option.is_empty()).collect()
}

/// Where a slider starts and ends, the start first whichever way they were written.
pub fn range(e: &Element) -> (f64, f64) {
    let (min, max) = (e.number("min").unwrap_or(0.0), e.number("max").unwrap_or(100.0));
    if min <= max { (min, max) } else { (max, min) }
}

/// The values a view starts with: what its `State` tags declare, the first to name a value
/// winning, then a start for any control bound to a name none declared.
pub fn declared(view: &View) -> Values {
    let mut values = Values::default();
    each(&view.nodes, &mut |e| {
        if e.tag != Tag::State {
            return;
        }
        for (name, value) in &e.attrs {
            let value = match value {
                Value::Number(n) => Val::Number(*n),
                Value::Flag(on) => Val::Flag(*on),
                Value::Text(s) => Val::Text(s.clone()),
                Value::Expr(_) => continue,
            };
            values.declare(name, value);
        }
    });
    each(&view.nodes, &mut |e| {
        let Some(name) = e.text("bind") else { return };
        match e.tag {
            Tag::Slider => values.declare(name, Val::Number(range(e).0)),
            Tag::Toggle => values.declare(name, Val::Flag(false)),
            Tag::Select => values.declare(name, Val::Text(options(e).first().copied().unwrap_or_default().to_owned())),
            _ => {}
        }
    });
    values
}

/// Whether anything in the view depends on its values, so that it needs settling.
pub fn is_live(view: &View) -> bool {
    let mut live = false;
    each(&view.nodes, &mut |e| {
        live |= matches!(e.tag, Tag::State | Tag::Slider | Tag::Toggle | Tag::Select | Tag::Show) || e.attrs.iter().any(|(_, v)| matches!(v, Value::Expr(_)));
    });
    live
}

/// An expression's answer as the value its attribute takes, or nothing when it is not one.
fn fit(kind: Kind, answer: Val) -> Option<Value> {
    Some(match (kind, answer) {
        (Kind::Condition | Kind::Flag, answer) => Value::Flag(answer.truthy()),
        (Kind::Text, answer) => Value::Text(answer.to_string()),
        (Kind::Number, Val::Number(n)) => Value::Number(n),
        (Kind::Whole(min, max), Val::Number(n)) => Value::Number(n.round().clamp(min, max)),
        (Kind::OneOf(words), Val::Text(s)) => {
            let word = s.trim().to_ascii_lowercase();
            return words.contains(&word.as_str()).then_some(Value::Text(word));
        }
        _ => return None,
    })
}

fn settled(e: &Element, values: &Values) -> Element {
    let spec = e.tag.spec();
    let attrs = e.attrs.iter().map(|(name, value)| {
        let worked = match value {
            Value::Expr(src) if e.tag != Tag::State => {
                let kind = spec.attrs.iter().find(|a| a.name == name).map(|a| a.kind);
                let answer = expr::read(src).ok().and_then(|x| x.eval(&|name| values.get(name).cloned()));
                kind.zip(answer).and_then(|(kind, answer)| fit(kind, answer))
            }
            _ => None,
        };
        (name.clone(), worked.unwrap_or_else(|| value.clone()))
    });
    let body = match &e.body {
        Body::Flow(nodes) => Body::Flow(settle_nodes(nodes, values)),
        body => body.clone(),
    };
    Element { tag: e.tag, attrs: attrs.collect(), body, open: e.open }
}

fn settle_nodes(nodes: &[Node], values: &Values) -> Vec<Node> {
    let settle = |node: &Node| match node {
        Node::Element(e) => Node::Element(settled(e, values)),
        text => text.clone(),
    };
    nodes.iter().map(settle).collect()
}

/// The view with every expression worked out against `values`. Each part keeps its place.
/// An expression that cannot be worked out stays as it was written.
pub fn settle(view: &View, values: &Values) -> View {
    View { nodes: settle_nodes(&view.nodes, values), notes: view.notes.clone(), open: view.open, cut_at: view.cut_at }
}

/// What is wrong with the expressions of a view, in words for its writer.
pub fn faults(view: &View) -> Vec<String> {
    let values = declared(view);
    let mut said = Vec::new();
    each(&view.nodes, &mut |e| {
        for (name, value) in &e.attrs {
            let Value::Expr(src) = value else { continue };
            let tag = e.tag.name();
            match expr::read(src) {
                Err(why) => said.push(format!("<{tag}> {name}={{{src}}} cannot be read: {why}. It is shown as written.")),
                Ok(x) => {
                    let unknown: Vec<&str> = x.names().into_iter().filter(|n| values.get(n).is_none()).collect();
                    if !unknown.is_empty() {
                        said.push(format!("<{tag}> {name}={{{src}}} reads `{}`, which no <State> declares. It is shown as written.", unknown.join("`, `")));
                    } else if x.eval(&|n| values.get(n).cloned()).is_none() {
                        said.push(format!("<{tag}> {name}={{{src}}} does not work out with the values <State> starts with. It is shown as written."));
                    }
                }
            }
        }
    });
    said
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse;

    const SRC: &str = "<State runs={10} cold={false} />\n<Slider bind=\"runs\" min={1} max={50} />\n<Toggle bind=\"cold\" label=\"Cold image\" />\n<Select bind=\"driver\" options=\"docker, local\" />\n<Stat label=\"Seconds\" value={cold ? runs * 48 : runs * 6} />\n<Show when={driver == 'local'}>\nNo image to pull.\n</Show>";

    fn stat(view: &View) -> Option<String> {
        let mut found = None;
        each(&view.nodes, &mut |e| {
            if e.tag == Tag::Stat {
                found = e.text("value").map(str::to_owned);
            }
        });
        found
    }

    #[test]
    fn a_view_starts_with_what_it_declares_and_its_controls_assume() {
        let view = parse(SRC).unwrap();
        let values = declared(&view);
        assert_eq!(values.get("runs"), Some(&Val::Number(10.0)));
        assert_eq!(values.get("cold"), Some(&Val::Flag(false)));
        assert_eq!(values.get("driver"), Some(&Val::Text("docker".into())));
        assert!(is_live(&view));
        assert!(!is_live(&parse("<Card title=\"T\">Body</Card>").unwrap()));
        assert!(faults(&view).is_empty(), "{:?}", faults(&view));
    }

    #[test]
    fn settling_works_each_expression_out_and_keeps_every_part_in_place() {
        let view = parse(SRC).unwrap();
        let mut values = declared(&view);
        let first = settle(&view, &values);
        assert_eq!(stat(&first).as_deref(), Some("60"));
        assert_eq!(first.nodes.len(), view.nodes.len());
        values.set("cold", Val::Flag(true));
        values.set("runs", Val::Number(2.0));
        values.set("nobody", Val::Number(1.0));
        assert_eq!(values.get("nobody"), None);
        assert_eq!(stat(&settle(&view, &values)).as_deref(), Some("96"));
    }

    #[test]
    fn an_expression_that_cannot_be_worked_out_stays_and_is_said() {
        let view = parse("<Stat label=\"A\" value={missing * 2} />\n<Stat label=\"B\" value={1 +} />").unwrap();
        let settled = settle(&view, &declared(&view));
        assert_eq!(settled, view);
        let said = faults(&view);
        assert!(said[0].contains("`missing`") && said[1].contains("cannot be read"), "{said:?}");
    }
}
