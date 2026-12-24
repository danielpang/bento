//! A Markdown pipe table, the data of `Table` and `Chart`.

use crate::tree::Refusal;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Align {
    Start,
    Center,
    End,
}

/// Rows of cells. Every row is as wide as the header. A cell is inline Markdown.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Table {
    pub headers: Vec<String>,
    pub align: Vec<Align>,
    pub rows: Vec<Vec<String>>,
}

impl Table {
    pub fn is_empty(&self) -> bool {
        self.headers.is_empty()
    }
}

/// Reads the first table in `src`: its rows run until a line that is not one.
pub(crate) fn parse(src: &str) -> Result<Table, Refusal> {
    let mut lines = src.lines().map(str::trim).skip_while(|l| !l.contains('|'));
    let Some(header) = lines.next() else {
        return Ok(Table::default());
    };
    let headers = cells(header);
    let width = headers.len();
    let mut table = Table {
        headers,
        align: vec![Align::Start; width],
        rows: Vec::new(),
    };
    for (i, line) in lines.take_while(|l| l.contains('|')).enumerate() {
        let mut row = cells(line);
        if i == 0 && is_rule(&row) {
            for (at, cell) in row.iter().take(width).enumerate() {
                table.align[at] = alignment(cell);
            }
            continue;
        }
        // A row with no cell yet is one still arriving.
        if row.is_empty() {
            continue;
        }
        if table.rows.len() == crate::MAX_ROWS {
            return Err(Refusal::TooManyRows);
        }
        row.resize(width, String::new());
        table.rows.push(row);
    }
    Ok(table)
}

fn is_rule(row: &[String]) -> bool {
    !row.is_empty()
        && row
            .iter()
            .all(|c| c.contains('-') && c.chars().all(|ch| matches!(ch, '-' | ':' | ' ')))
}

fn alignment(cell: &str) -> Align {
    match (cell.starts_with(':'), cell.ends_with(':')) {
        (true, true) => Align::Center,
        (false, true) => Align::End,
        _ => Align::Start,
    }
}

/// Splits a row at its pipes, up to [`MAX_COLUMNS`](crate::MAX_COLUMNS) cells. A pipe in a
/// code span or after a backslash is part of its cell.
fn cells(line: &str) -> Vec<String> {
    let line = line.strip_prefix('|').unwrap_or(line);
    let mut ticks_left = line.matches('`').count();
    let mut out = Vec::new();
    let mut cell = String::new();
    let mut in_code = false;
    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        if out.len() == crate::MAX_COLUMNS {
            return out;
        }
        match ch {
            '`' => {
                ticks_left -= 1;
                // A backtick with none after it opens nothing.
                in_code = !in_code && ticks_left > 0;
                cell.push(ch);
            }
            '\\' if chars.peek() == Some(&'|') => {
                chars.next();
                cell.push('|');
            }
            '|' if !in_code => out.push(std::mem::take(&mut cell).trim().to_string()),
            _ => cell.push(ch),
        }
    }
    if !cell.trim().is_empty() {
        out.push(cell.trim().to_string());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_table_reads_headers_alignment_and_rows() {
        let t = parse(
            "| Driver | Runs | Share |\n|:--|--:|:-:|\n| docker | 1,204 | 71% |\n| local | 492 |\n",
        )
        .unwrap();
        assert_eq!(t.headers, ["Driver", "Runs", "Share"]);
        assert_eq!(t.align, [Align::Start, Align::End, Align::Center]);
        assert_eq!(
            t.rows,
            [vec!["docker", "1,204", "71%"], vec!["local", "492", ""]]
        );
    }

    #[test]
    fn a_table_without_its_rule_or_outer_pipes_still_reads() {
        let t = parse("Month | Cost\nJan | 12\nFeb | 15").unwrap();
        assert_eq!(t.headers, ["Month", "Cost"]);
        assert_eq!(t.rows.len(), 2);
    }

    #[test]
    fn a_pipe_in_code_or_escaped_stays_in_its_cell() {
        let t = parse("| a | b |\n|---|---|\n| `x | y` | 1 \\| 2 |").unwrap();
        assert_eq!(t.rows, [vec!["`x | y`", "1 | 2"]]);
    }

    #[test]
    fn a_row_wider_than_the_header_is_cut_to_it() {
        let t = parse("| a |\n|---|\n| 1 | 2 | 3 |").unwrap();
        assert_eq!(t.rows, [vec!["1"]]);
    }

    #[test]
    fn a_table_ends_at_the_first_line_that_is_not_a_row() {
        let t = parse("Runs by driver:\n| a |\n|---|\n| 1 |\n\n| b |\n|---|\n| 2 |").unwrap();
        assert_eq!(t.headers, ["a"]);
        assert_eq!(t.rows, [vec!["1"]]);
    }

    #[test]
    fn a_lone_backtick_does_not_hide_the_pipes_after_it() {
        let t = parse("| a | b |\n|---|---|\n| it`s | 2 |").unwrap();
        assert_eq!(t.rows, [vec!["it`s", "2"]]);
    }

    #[test]
    fn a_row_still_arriving_is_not_an_empty_row() {
        let t = parse("| a |\n|---|\n| 1 |\n|").unwrap();
        assert_eq!(t.rows.len(), 1);
    }

    #[test]
    fn a_table_keeps_no_more_columns_than_the_limit() {
        let wide = "|x".repeat(100_000);
        let t = parse(&format!("{wide}\n{}", "|\n".repeat(400))).unwrap();
        assert_eq!(t.headers.len(), crate::MAX_COLUMNS);
        assert!(t.rows.is_empty());
    }

    #[test]
    fn no_table_is_an_empty_one() {
        assert!(parse("just words").unwrap().is_empty());
        assert!(parse("").unwrap().is_empty());
    }

    #[test]
    fn more_rows_than_the_limit_is_refused() {
        let mut src = String::from("| n |\n|---|\n");
        for n in 0..crate::MAX_ROWS {
            src.push_str(&format!("| {n} |\n"));
        }
        assert_eq!(parse(&src).unwrap().rows.len(), crate::MAX_ROWS);
        src.push_str("| one more |\n");
        assert_eq!(parse(&src), Err(Refusal::TooManyRows));
    }
}
