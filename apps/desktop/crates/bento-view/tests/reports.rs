//! The server checks views with a build of this crate. It reads the same file, so a reader
//! changed without rebuilding the server's copy fails there.
//!
//! To write the reports again after a change that means to change them:
//! `BENTO_WRITE_REPORTS=1 cargo test -p bento-view --test reports`

const PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/reports.json");

/// The file is a list of `{"view": .., "report": ..}`, written by this test, so reading it
/// needs no more than its two kinds of line.
fn unquoted(line: &str, key: &str) -> Option<String> {
    let rest = line.trim().strip_prefix(&format!("\"{key}\": \""))?;
    let rest = rest.strip_suffix(',').unwrap_or(rest).strip_suffix('"')?;
    let mut out = String::new();
    let mut chars = rest.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => match chars.next()? {
                'n' => out.push('\n'),
                other => out.push(other),
            },
            c => out.push(c),
        }
    }
    Some(out)
}

fn quoted(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
}

#[test]
fn every_report_is_what_the_file_says() {
    let file = std::fs::read_to_string(PATH).unwrap();
    let views: Vec<String> = file.lines().filter_map(|l| unquoted(l, "view")).collect();
    let reports: Vec<String> = file.lines().filter_map(|l| unquoted(l, "report")).collect();
    assert!(views.len() >= 5 && views.len() == reports.len());
    if std::env::var_os("BENTO_WRITE_REPORTS").is_some() {
        let entries: Vec<String> = views
            .iter()
            .map(|view| {
                let report = bento_view::report(view);
                format!(
                    "  {{\n    \"view\": \"{}\",\n    \"report\": \"{}\"\n  }}",
                    quoted(view),
                    quoted(&report)
                )
            })
            .collect();
        std::fs::write(PATH, format!("[\n{}\n]\n", entries.join(",\n"))).unwrap();
        return;
    }
    for (view, report) in views.iter().zip(&reports) {
        assert_eq!(&bento_view::report(view), report, "{view}");
    }
}
