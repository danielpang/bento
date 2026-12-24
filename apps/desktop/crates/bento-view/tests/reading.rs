//! What a view reads to: each tag, and each mistake an agent makes writing one.

mod support;

use bento_view::{Body, Element, Node, Problem, Refusal, Tag, Value, View, parse};
use support::{FIXTURES, elements};

fn read(src: &str) -> View {
    parse(src).expect("within the limits")
}

fn only(view: &View) -> &Element {
    match view.nodes.as_slice() {
        [Node::Element(e)] => e,
        other => panic!("expected one element, read {other:?}"),
    }
}

fn problems(view: &View) -> Vec<&Problem> {
    view.notes.iter().map(|n| &n.problem).collect()
}

fn text(node: &Node) -> &str {
    match node {
        Node::Text(s) => s,
        Node::Element(e) => panic!("expected text, read <{}>", e.tag.name()),
    }
}

#[test]
fn the_fixtures_read_whole_with_nothing_to_note() {
    for (name, src) in FIXTURES {
        let view = read(src);
        assert_eq!(problems(&view), Vec::<&Problem>::new(), "{name}");
        assert!(!view.open, "{name}");
        assert_eq!(view.cut_at, None, "{name}");
    }
}

#[test]
fn every_tag_of_the_catalog_is_in_a_fixture() {
    let mut seen: Vec<Tag> = FIXTURES
        .iter()
        .flat_map(|(_, src)| {
            elements(&read(src))
                .iter()
                .map(|e| e.tag)
                .collect::<Vec<_>>()
        })
        .collect();
    seen.dedup();
    for tag in Tag::ALL {
        assert!(seen.contains(&tag), "no fixture holds <{}>", tag.name());
    }
}

#[test]
fn plain_markdown_is_one_text() {
    let view = read("Just **words**, a < b, and `<Card>` in code.\n\n- a list\n");
    assert_eq!(
        view.nodes,
        [Node::Text(
            "Just **words**, a < b, and `<Card>` in code.\n\n- a list".into()
        )]
    );
    assert!(view.notes.is_empty());
}

#[test]
fn nested_tags_hold_their_markdown_without_its_indentation() {
    let view = read(
        "<Columns>\n  <Card title=\"Left\">\n    One.\n\n        code\n  </Card>\n  <Card>\n    Two.\n  </Card>\n</Columns>",
    );
    let columns = only(&view);
    assert_eq!(columns.tag, Tag::Columns);
    let cards: Vec<_> = columns.items(Tag::Card).collect();
    assert_eq!(cards.len(), 2);
    assert_eq!(cards[0].text("title"), Some("Left"));
    assert_eq!(text(&cards[0].children()[0]), "One.\n\n    code");
    assert_eq!(cards[1].text("title"), None);
    assert_eq!(columns.children().len(), 2);
}

#[test]
fn text_and_a_tag_on_one_line_stay_in_order() {
    let view = read("Status: <Badge tone=\"success\">ready</Badge> since noon.");
    assert_eq!(text(&view.nodes[0]), "Status: ");
    let Node::Element(badge) = &view.nodes[1] else {
        panic!()
    };
    assert_eq!(
        (badge.tag, badge.raw(), badge.text("tone")),
        (Tag::Badge, Some("ready"), Some("success"))
    );
    assert_eq!(text(&view.nodes[2]), " since noon.");
}

#[test]
fn code_is_kept_as_written_tags_and_all() {
    let view = read(
        "<Code file=\"a.tsx\" lines=\"3-5\" lang=\"tsx\">\n  return (\n    <Card title={t}>\n      {a < b}\n    </Card>\n  );\n</Code>",
    );
    let code = only(&view);
    assert_eq!(
        code.raw(),
        Some("return (\n  <Card title={t}>\n    {a < b}\n  </Card>\n);")
    );
    assert_eq!(
        (code.text("file"), code.text("lines"), code.text("lang")),
        (Some("a.tsx"), Some("3-5"), Some("tsx"))
    );
    assert!(view.notes.is_empty());
}

#[test]
fn a_diagram_diff_tree_and_copy_are_raw_too() {
    for (tag, name) in [
        (Tag::Diagram, "Diagram"),
        (Tag::Diff, "Diff"),
        (Tag::Tree, "Tree"),
        (Tag::Copy, "Copy"),
    ] {
        let view = read(&format!("<{name}>\n  A --> B\n    <b>\n</{name}>"));
        assert_eq!(
            (only(&view).tag, only(&view).raw()),
            (tag, Some("A --> B\n  <b>"))
        );
    }
}

#[test]
fn a_table_and_a_chart_read_their_rows() {
    let view = read(
        "<Chart kind=\"LINE\" unit=\"ms\">\n  | Day | p50 |\n  |---|--:|\n  | Mon | 12 |\n  | Tue | 15 |\n</Chart>",
    );
    let chart = only(&view);
    assert_eq!(chart.text("kind"), Some("line"));
    let table = chart.table().unwrap();
    assert_eq!(table.headers, ["Day", "p50"]);
    assert_eq!(table.rows, [vec!["Mon", "12"], vec!["Tue", "15"]]);

    let view = read("<Table sortable filter=\"false\">\n| a |\n|---|\n| 1 |\n</Table>");
    assert!(only(&view).flag("sortable"));
    assert!(!only(&view).flag("filter"));
}

#[test]
fn a_tag_that_stands_alone_needs_no_slash() {
    let view = read("<Image src=\"artifacts/a.png\">\nafter\n<Stat label=\"Runs\" value={12}/>");
    assert_eq!(view.nodes.len(), 3);
    let Node::Element(image) = &view.nodes[0] else {
        panic!()
    };
    assert_eq!(
        (image.tag, &image.body, image.open),
        (Tag::Image, &Body::Empty, false)
    );
    let Node::Element(stat) = &view.nodes[2] else {
        panic!()
    };
    assert_eq!(stat.text("value"), Some("12"));
    assert!(view.notes.is_empty());
}

#[test]
fn values_are_fitted_to_what_the_attribute_takes() {
    let grid = read("<Grid columns=\"3\"></Grid>");
    assert_eq!(only(&grid).number("columns"), Some(3.0));
    assert_eq!(
        only(&read("<Grid columns={9}/>")).number("columns"),
        Some(4.0)
    );
    assert_eq!(
        only(&read("<Grid columns=2/>")).number("columns"),
        Some(2.0)
    );
    assert!(only(&read("<Details summary=\"More\" open=\"true\"></Details>")).flag("open"));
    assert!(only(&read("<Details summary=\"More\" open></Details>")).flag("open"));
    assert_eq!(
        only(&read("<Open file=\"a.rs\" line={12.4}>a</Open>")).number("line"),
        Some(12.0)
    );
    assert_eq!(
        only(&read("<Card title={\"Quoted\"}/>")).text("title"),
        Some("Quoted")
    );
}

#[test]
fn an_expression_is_kept_as_written() {
    let view = read(
        "<Show when={runs > 8 && region == \"eu\"}>x</Show>\n<Card title={name}/>\n<Show when=\"detailed\">y</Show>",
    );
    let all = elements(&view);
    assert_eq!(
        all[0].value("when"),
        Some(&Value::Expr("runs > 8 && region == \"eu\"".into()))
    );
    assert_eq!(all[1].value("title"), Some(&Value::Expr("name".into())));
    assert_eq!(all[1].text("title"), None);
    assert_eq!(all[2].value("when"), Some(&Value::Expr("detailed".into())));
    assert!(view.notes.is_empty());
}

#[test]
fn state_declares_any_name_with_a_value_known_now() {
    let view =
        read("<State runs={4} rate=0.5 region=\"eu\" detailed label={\"x\"} bad={runs + 1}/>");
    let state = only(&view);
    assert_eq!(state.number("runs"), Some(4.0));
    assert_eq!(state.number("rate"), Some(0.5));
    assert_eq!(state.text("region"), Some("eu"));
    assert!(state.flag("detailed"));
    assert_eq!(state.text("label"), Some("x"));
    assert_eq!(state.value("bad"), None);
    assert!(matches!(
        problems(&view)[..],
        [Problem::WrongValue {
            tag: Tag::State,
            ..
        }]
    ));
}

#[test]
fn a_wrong_value_or_unknown_attribute_is_left_out_and_noted() {
    let view = read(
        "<Callout tone=\"purple\" style=\"color:red\" onclick=\"x()\" title=\"Kept\">Body</Callout>",
    );
    let callout = only(&view);
    assert_eq!(
        callout.attrs,
        [("title".to_string(), Value::Text("Kept".into()))]
    );
    assert_eq!(
        problems(&view),
        [
            &Problem::WrongValue {
                tag: Tag::Callout,
                name: "tone".into(),
                wants: "one of the words the tag takes"
            },
            &Problem::UnknownAttribute {
                tag: Tag::Callout,
                name: "style".into()
            },
            &Problem::UnknownAttribute {
                tag: Tag::Callout,
                name: "onclick".into()
            },
        ]
    );
}

#[test]
fn a_choice_sends_only_the_words_on_it() {
    let view = read(
        "<Choices>\n  <Choice value=\"rm -rf\" send=\"x\">Show <b>the</b> tests</Choice>\n</Choices>",
    );
    let choice = only(&view).items(Tag::Choice).next().unwrap();
    assert!(choice.attrs.is_empty());
    assert_eq!(choice.raw(), Some("Show <b>the</b> tests"));
    assert_eq!(view.notes.len(), 2);
}

#[test]
fn a_missing_attribute_is_noted_and_the_tag_stays() {
    let view = read("<Tabs><Tab>One</Tab></Tabs>");
    assert_eq!(only(&view).items(Tag::Tab).count(), 1);
    assert_eq!(
        problems(&view),
        [&Problem::Missing {
            tag: Tag::Tab,
            name: "label"
        }]
    );
}

#[test]
fn a_tag_outside_its_parent_is_noted_and_stays() {
    let view = read("<Card><Step title=\"One\">Body</Step></Card>");
    assert_eq!(only(&view).items(Tag::Step).count(), 1);
    assert_eq!(
        problems(&view),
        [&Problem::Misplaced {
            tag: Tag::Step,
            belongs_in: Tag::Steps
        }]
    );
}

#[test]
fn an_unknown_tag_is_dropped_and_its_contents_stay() {
    let view =
        read("<Carousel speed=\"2\">\n  One **two**.\n  <Card>In</Card>\n</Carousel>\n<Spacer/>");
    assert_eq!(text(&view.nodes[0]), "One **two**.");
    assert!(matches!(&view.nodes[1], Node::Element(e) if e.tag == Tag::Card));
    assert_eq!(view.nodes.len(), 2);
    assert_eq!(
        problems(&view),
        [
            &Problem::UnknownTag("Carousel".into()),
            &Problem::UnknownTag("Spacer".into())
        ]
    );
}

#[test]
fn html_lowercase_tags_and_types_are_text() {
    let src = "A <div onclick=\"x()\">div</div>, a <script>alert(1)</script>, a `Vec<String>`, an Option<Card> and Map<Key, Value>.";
    let view = read(src);
    assert_eq!(view.nodes, [Node::Text(src.into())]);
    assert!(view.notes.is_empty());
}

#[test]
fn a_closing_tag_closes_what_was_left_open_inside_it() {
    let view = read("<Card>\n  <Details summary=\"More\">\n    Inner\n</Card>\nAfter");
    let Node::Element(card) = &view.nodes[0] else {
        panic!()
    };
    let details = card.items(Tag::Details).next().unwrap();
    assert_eq!(text(&details.children()[0]), "Inner");
    assert!(!card.open && !details.open);
    assert_eq!(text(&view.nodes[1]), "After");
    assert_eq!(problems(&view), [&Problem::NeverClosed(Tag::Details)]);
    assert!(!view.open);
}

#[test]
fn a_closing_tag_with_nothing_to_close_is_dropped() {
    let view = read("One</Card> two");
    assert_eq!(view.nodes, [Node::Text("One two".into())]);
    assert_eq!(problems(&view), [&Problem::NothingToClose(Tag::Card)]);
}

#[test]
fn the_end_of_the_text_closes_every_open_tag() {
    let view = read(
        "<Steps>\n  <Step title=\"One\">\n    Done.\n  </Step>\n  <Step title=\"Two\">\n    Still writ",
    );
    assert!(view.open);
    let steps = only(&view);
    let all: Vec<_> = steps.items(Tag::Step).collect();
    assert!(steps.open && !all[0].open && all[1].open);
    assert_eq!(text(&all[1].children()[0]), "Still writ");
    assert_eq!(view.cut_at, None);
}

#[test]
fn a_tag_cut_mid_word_is_left_out_until_it_is_whole() {
    let whole = "Intro\n<Card title=\"Driver\">Body</Card>";
    for end in "Intro\n<".len()..whole.find('>').unwrap() + 1 {
        let view = read(&whole[..end]);
        assert_eq!(
            view.nodes,
            [Node::Text("Intro".into())],
            "{}",
            &whole[..end]
        );
        assert_eq!(view.cut_at, Some("Intro\n".len()));
        assert!(view.open);
    }
    assert_eq!(read(whole).nodes.len(), 2);
}

#[test]
fn raw_text_still_arriving_leaves_out_its_half_written_closing_tag() {
    for (src, want) in [
        ("<Code>\n  let a = 1;\n</Co", "let a = 1;"),
        ("<Code>\n  a <", "a"),
        ("<Code>\n  a < b", "a < b"),
    ] {
        let view = read(src);
        assert_eq!(only(&view).raw(), Some(want), "{src}");
        assert!(only(&view).open && view.open);
    }
}

#[test]
fn a_code_fence_or_span_hides_tags_and_an_unclosed_one_ends_by_itself() {
    let view = read("```tsx\n<Card>\n```\n<Badge>a</Badge>");
    assert_eq!(text(&view.nodes[0]), "```tsx\n<Card>\n```");
    assert!(matches!(&view.nodes[1], Node::Element(e) if e.tag == Tag::Badge));

    let view = read("a `<Card> b\n<Badge>x</Badge>");
    assert_eq!(text(&view.nodes[0]), "a `<Card> b");
    assert!(matches!(&view.nodes[1], Node::Element(e) if e.tag == Tag::Badge));

    let view = read("``a ` <Card>`` <Badge>x</Badge>");
    assert_eq!(text(&view.nodes[0]), "``a ` <Card>`` ");
    assert_eq!(view.nodes.len(), 2);
}

#[test]
fn a_block_past_a_limit_is_refused() {
    assert_eq!(
        parse(&"a".repeat(bento_view::MAX_BYTES + 1)),
        Err(Refusal::TooLong)
    );
    assert!(parse(&"a".repeat(bento_view::MAX_BYTES)).is_ok());

    let deep = "<Card>".repeat(bento_view::MAX_DEPTH);
    assert!(parse(&deep).is_ok());
    assert_eq!(parse(&format!("{deep}<Card>")), Err(Refusal::TooDeep));

    let many = "<Stat label=\"a\" value=\"1\"/>".repeat(bento_view::MAX_NODES);
    assert!(parse(&many).is_ok());
    assert_eq!(
        parse(&format!("{many}<Stat label=\"a\" value=\"1\"/>")),
        Err(Refusal::TooManyParts)
    );

    let rows = "| 1 |\n".repeat(bento_view::MAX_ROWS + 1);
    assert_eq!(
        parse(&format!("<Table>\n| n |\n|---|\n{rows}</Table>")),
        Err(Refusal::TooManyRows)
    );
}

#[test]
fn every_problem_and_refusal_says_itself_without_a_dash() {
    let view =
        read("<Foo><Card bad=\"1\" title><Tab>x</Tab></Card></Steps><Step title=\"a\"><Card");
    let mut said: Vec<String> = view.notes.iter().map(|n| n.problem.to_string()).collect();
    said.extend(
        [
            Refusal::TooLong,
            Refusal::TooManyParts,
            Refusal::TooDeep,
            Refusal::TooManyRows,
        ]
        .map(|r| r.to_string()),
    );
    assert!(said.len() >= 11, "{said:?}");
    for line in said {
        assert!(
            !line.contains('\u{2014}') && !line.contains('\u{2013}') && !line.contains(" - "),
            "{line}"
        );
    }
}
