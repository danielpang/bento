//! The catalog: every tag a view may hold, what it takes, and where it may stand.

/// A tag of the catalog.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Tag {
    Columns,
    Grid,
    Card,
    Tabs,
    Tab,
    Details,
    Diagram,
    Code,
    Diff,
    Tree,
    Steps,
    Step,
    Table,
    Chart,
    Callout,
    Stat,
    Badge,
    Keys,
    Key,
    Compare,
    Option,
    Timeline,
    Event,
    Image,
    State,
    Slider,
    Toggle,
    Select,
    Show,
    Choices,
    Choice,
    Open,
    Copy,
}

/// What stands between a tag and its closing tag.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Content {
    /// Markdown, and more tags.
    Flow,
    /// Text kept as written, up to the tag's own closing tag.
    Raw,
    /// A short label: plain text a person reads on a control, and nothing they cannot see.
    Label,
    /// A Markdown pipe table.
    Table,
    /// Nothing: the tag stands alone.
    Empty,
}

/// What an attribute's value has to be.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Text,
    Number,
    /// A whole number, held to this range.
    Whole(f64, f64),
    Flag,
    /// One of these words.
    OneOf(&'static [&'static str]),
    /// The name of a state value.
    Name,
    /// A condition, worked out when the view is drawn.
    Condition,
}

/// One attribute a tag takes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Attr {
    pub name: &'static str,
    pub kind: Kind,
    pub required: bool,
}

/// What the catalog says of one tag.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Spec {
    pub content: Content,
    /// The only tag this one may stand directly inside.
    pub parent: Option<Tag>,
    pub attrs: &'static [Attr],
    /// The tag declares names of its own (`State`), so any attribute is one.
    pub open_attrs: bool,
}

const TONES: &[&str] = &["neutral", "info", "success", "warning", "danger"];

const fn opt(name: &'static str, kind: Kind) -> Attr {
    Attr {
        name,
        kind,
        required: false,
    }
}

const fn req(name: &'static str, kind: Kind) -> Attr {
    Attr {
        name,
        kind,
        required: true,
    }
}

const fn spec(content: Content, attrs: &'static [Attr]) -> Spec {
    Spec {
        content,
        parent: None,
        attrs,
        open_attrs: false,
    }
}

const fn inside(parent: Tag, content: Content, attrs: &'static [Attr]) -> Spec {
    Spec {
        content,
        parent: Some(parent),
        attrs,
        open_attrs: false,
    }
}

impl Tag {
    pub const ALL: [Tag; 33] = [
        Tag::Columns,
        Tag::Grid,
        Tag::Card,
        Tag::Tabs,
        Tag::Tab,
        Tag::Details,
        Tag::Diagram,
        Tag::Code,
        Tag::Diff,
        Tag::Tree,
        Tag::Steps,
        Tag::Step,
        Tag::Table,
        Tag::Chart,
        Tag::Callout,
        Tag::Stat,
        Tag::Badge,
        Tag::Keys,
        Tag::Key,
        Tag::Compare,
        Tag::Option,
        Tag::Timeline,
        Tag::Event,
        Tag::Image,
        Tag::State,
        Tag::Slider,
        Tag::Toggle,
        Tag::Select,
        Tag::Show,
        Tag::Choices,
        Tag::Choice,
        Tag::Open,
        Tag::Copy,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Tag::Columns => "Columns",
            Tag::Grid => "Grid",
            Tag::Card => "Card",
            Tag::Tabs => "Tabs",
            Tag::Tab => "Tab",
            Tag::Details => "Details",
            Tag::Diagram => "Diagram",
            Tag::Code => "Code",
            Tag::Diff => "Diff",
            Tag::Tree => "Tree",
            Tag::Steps => "Steps",
            Tag::Step => "Step",
            Tag::Table => "Table",
            Tag::Chart => "Chart",
            Tag::Callout => "Callout",
            Tag::Stat => "Stat",
            Tag::Badge => "Badge",
            Tag::Keys => "Keys",
            Tag::Key => "Key",
            Tag::Compare => "Compare",
            Tag::Option => "Option",
            Tag::Timeline => "Timeline",
            Tag::Event => "Event",
            Tag::Image => "Image",
            Tag::State => "State",
            Tag::Slider => "Slider",
            Tag::Toggle => "Toggle",
            Tag::Select => "Select",
            Tag::Show => "Show",
            Tag::Choices => "Choices",
            Tag::Choice => "Choice",
            Tag::Open => "Open",
            Tag::Copy => "Copy",
        }
    }

    /// The tag of this exact name. Names are case sensitive, as the agent is taught them.
    pub fn named(name: &str) -> Option<Tag> {
        Tag::ALL.into_iter().find(|t| t.name() == name)
    }

    /// Whether the app draws this tag as a part of its own yet. Until it does the tag's words
    /// are shown plainly, agents are not taught it, and a check says so.
    pub fn has_part(self) -> bool {
        !matches!(
            self,
            Tag::Image
                | Tag::State
                | Tag::Slider
                | Tag::Toggle
                | Tag::Select
                | Tag::Show
                | Tag::Choices
                | Tag::Choice
                | Tag::Open
                | Tag::Copy
        )
    }

    pub fn spec(self) -> Spec {
        use Content::{Empty, Flow, Label, Raw};
        use Kind::{Condition, Flag, Name, Number, OneOf, Text, Whole};
        /// A list of attributes that lives as long as the catalog.
        macro_rules! attrs {
            ($($attr:expr),* $(,)?) => {{
                const ATTRS: &[Attr] = &[$($attr),*];
                ATTRS
            }};
        }
        match self {
            Tag::Columns
            | Tag::Tabs
            | Tag::Steps
            | Tag::Keys
            | Tag::Compare
            | Tag::Timeline
            | Tag::Choices => spec(Flow, &[]),
            Tag::Grid => spec(Flow, attrs![opt("columns", Whole(1.0, 4.0))]),
            Tag::Card => spec(Flow, attrs![opt("title", Text)]),
            Tag::Tab => inside(Tag::Tabs, Flow, attrs![req("label", Text)]),
            Tag::Details => spec(Flow, attrs![req("summary", Text), opt("open", Flag)]),
            Tag::Diagram | Tag::Tree => spec(Raw, attrs![opt("title", Text)]),
            Tag::Code => spec(
                Raw,
                attrs![
                    opt("file", Text),
                    opt("lines", Text),
                    opt("lang", Text),
                    opt("title", Text)
                ],
            ),
            Tag::Diff => spec(Raw, attrs![opt("file", Text)]),
            Tag::Step => inside(Tag::Steps, Flow, attrs![req("title", Text)]),
            Tag::Table => spec(
                Content::Table,
                attrs![opt("sortable", Flag), opt("filter", Flag)],
            ),
            Tag::Chart => spec(
                Content::Table,
                attrs![
                    opt("kind", OneOf(&["bar", "line"])),
                    opt("title", Text),
                    opt("unit", Text)
                ],
            ),
            Tag::Callout => spec(Flow, attrs![opt("tone", OneOf(TONES)), opt("title", Text)]),
            Tag::Stat => spec(
                Empty,
                attrs![
                    req("label", Text),
                    req("value", Text),
                    opt("hint", Text),
                    opt("tone", OneOf(TONES))
                ],
            ),
            Tag::Badge => spec(Label, attrs![opt("tone", OneOf(TONES))]),
            Tag::Key => inside(Tag::Keys, Flow, attrs![req("label", Text)]),
            Tag::Option => inside(
                Tag::Compare,
                Flow,
                attrs![req("title", Text), opt("recommended", Flag)],
            ),
            Tag::Event => inside(
                Tag::Timeline,
                Flow,
                attrs![req("when", Text), opt("title", Text)],
            ),
            Tag::Image => spec(Empty, attrs![req("src", Text), opt("alt", Text)]),
            Tag::State => Spec {
                content: Empty,
                parent: None,
                attrs: &[],
                open_attrs: true,
            },
            Tag::Slider => spec(
                Empty,
                attrs![
                    req("bind", Name),
                    opt("min", Number),
                    opt("max", Number),
                    opt("step", Number),
                    opt("label", Text),
                ],
            ),
            Tag::Toggle => spec(Empty, attrs![req("bind", Name), opt("label", Text)]),
            Tag::Select => spec(
                Empty,
                attrs![req("bind", Name), req("options", Text), opt("label", Text)],
            ),
            Tag::Show => spec(Flow, attrs![req("when", Condition)]),
            // No attribute holds what a choice sends: it sends the words on it.
            Tag::Choice => inside(Tag::Choices, Label, &[]),
            Tag::Open => spec(
                Label,
                attrs![req("file", Text), opt("line", Whole(1.0, 10_000_000.0))],
            ),
            Tag::Copy => spec(Raw, attrs![opt("label", Text)]),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_tag_is_found_by_its_own_name_and_no_other_spelling() {
        for tag in Tag::ALL {
            assert_eq!(Tag::named(tag.name()), Some(tag));
            assert_eq!(Tag::named(&tag.name().to_lowercase()), None);
        }
        assert_eq!(Tag::named("Script"), None);
    }

    #[test]
    fn a_tag_with_a_parent_names_one_that_takes_children() {
        for tag in Tag::ALL {
            if let Some(parent) = tag.spec().parent {
                assert_eq!(parent.spec().content, Content::Flow, "{tag:?}");
            }
        }
    }

    #[test]
    fn a_choice_takes_no_attribute() {
        assert!(Tag::Choice.spec().attrs.is_empty());
        assert!(!Tag::Choice.spec().open_attrs);
    }
}
