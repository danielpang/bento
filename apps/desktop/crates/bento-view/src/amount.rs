//! A table cell read as an amount, and an amount said back.

/// What an amount is measured in. Two amounts compare only within one kind.
#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    Plain,
    Time,
    Bytes,
    /// Any other unit, as written: `%`, `$`, `runs`.
    Other(String),
}

/// A cell that reads as a number: `1,240`, `-$3.50`, `12 ms`, `48%`, `1.2k`, `3e5`.
#[derive(Clone, Debug, PartialEq)]
pub struct Amount {
    /// As written, before its unit.
    pub written: f64,
    /// In the smallest unit of its kind, so `1.2 s` is more than `900 ms`.
    pub scaled: f64,
    pub kind: Kind,
    /// The unit as written, so a column in one unit can be told from a mixed one.
    pub unit: String,
}

const TIME: &[(&str, f64)] = &[
    ("ns", 1e-6),
    ("us", 1e-3),
    ("µs", 1e-3),
    ("ms", 1.0),
    ("s", 1e3),
    ("sec", 1e3),
    ("min", 6e4),
    ("m", 6e4),
    ("h", 3.6e6),
    ("hr", 3.6e6),
    ("d", 8.64e7),
];
const BYTES: &[(&str, f64)] = &[
    ("b", 1.0),
    ("kb", 1e3),
    ("mb", 1e6),
    ("gb", 1e9),
    ("tb", 1e12),
    ("kib", 1024.0),
    ("mib", 1_048_576.0),
    ("gib", 1_073_741_824.0),
];
/// Case matters here: `m` is minutes and `M` is millions.
const COUNT: &[(&str, f64)] = &[("k", 1e3), ("K", 1e3), ("M", 1e6), ("B", 1e9)];

const CURRENCY: [char; 3] = ['$', '€', '£'];

/// Digits with commas only between groups of three, an optional fraction and exponent.
fn digits(text: &str) -> Option<(f64, &str)> {
    let bytes = text.as_bytes();
    let mut end = 0;
    let mut clean = String::new();
    let whole = bytes
        .iter()
        .take_while(|b| b.is_ascii_digit() || matches!(b, b',' | b'_'))
        .count();
    let groups: Vec<&str> = text[..whole].split([',', '_']).collect();
    let grouped = groups.len() == 1
        || (!groups[0].is_empty()
            && groups[0].len() <= 3
            && groups[1..].iter().all(|g| g.len() == 3));
    if !grouped {
        return None;
    }
    clean.extend(groups);
    end += whole;
    if bytes.get(end) == Some(&b'.') {
        let fraction = bytes[end + 1..]
            .iter()
            .take_while(|b| b.is_ascii_digit())
            .count();
        clean.push_str(&text[end..end + 1 + fraction]);
        end += 1 + fraction;
    }
    if clean.is_empty() || clean == "." {
        return None;
    }
    if matches!(bytes.get(end), Some(b'e' | b'E')) {
        let sign = usize::from(matches!(bytes.get(end + 1), Some(b'-' | b'+')));
        let exponent = bytes[end + 1 + sign..]
            .iter()
            .take_while(|b| b.is_ascii_digit())
            .count();
        if exponent > 0 {
            clean.push_str(&text[end..end + 1 + sign + exponent]);
            end += 1 + sign + exponent;
        }
    }
    let value: f64 = clean.parse().ok()?;
    value.is_finite().then_some((value, &text[end..]))
}

pub fn read(cell: &str) -> Option<Amount> {
    let cell = cell.trim().trim_matches(['*', '_', '`', '~']).trim();
    let cell = cell.trim_start_matches(['~', '<', '>', '≈']).trim_start();
    let (negative, cell) = match cell.strip_prefix(['-', '−']) {
        Some(rest) => (true, rest),
        None => (false, cell.strip_prefix('+').unwrap_or(cell)),
    };
    let currency = cell.chars().next().filter(|c| CURRENCY.contains(c));
    let cell = currency.map_or(cell, |c| &cell[c.len_utf8()..]);
    let (negative, cell) = match cell.strip_prefix('-') {
        Some(rest) if currency.is_some() => (!negative, rest),
        _ => (negative, cell),
    };
    let (value, rest) = digits(cell)?;
    let value = if negative { -value } else { value };
    let unit = rest.trim();
    // One word of unit, with no more digits in it: `12:30`, `3/5` and `v1.2.3` are not amounts.
    if unit.chars().any(|c| {
        c.is_ascii_digit() || c.is_whitespace() || matches!(c, ':' | '/' | '.' | ',' | '-')
    }) {
        return None;
    }
    let amount = |scale: f64, kind: Kind, unit: String| {
        Some(Amount {
            written: value,
            scaled: value * scale,
            kind,
            unit,
        })
    };
    if let Some(c) = currency {
        let scale = COUNT
            .iter()
            .find(|(name, _)| *name == unit)
            .map(|(_, scale)| *scale);
        return match (scale, unit.is_empty()) {
            (Some(scale), _) => amount(scale, Kind::Other(c.into()), format!("{c}{unit}")),
            (None, true) => amount(1.0, Kind::Other(c.into()), c.into()),
            (None, false) => None,
        };
    }
    if unit.is_empty() {
        return amount(1.0, Kind::Plain, String::new());
    }
    if let Some((_, scale)) = COUNT.iter().find(|(name, _)| *name == unit) {
        return amount(*scale, Kind::Plain, unit.into());
    }
    let lower = unit.to_lowercase();
    if let Some((_, scale)) = TIME.iter().find(|(name, _)| *name == lower) {
        return amount(*scale, Kind::Time, unit.into());
    }
    if let Some((_, scale)) = BYTES.iter().find(|(name, _)| *name == lower) {
        return amount(*scale, Kind::Bytes, unit.into());
    }
    amount(1.0, Kind::Other(lower), unit.into())
}

/// A cell that stands for "no value here".
pub fn blank(cell: &str) -> bool {
    matches!(
        cell.trim().to_lowercase().as_str(),
        "" | "-" | "–" | "—" | "n/a" | "na" | "none" | "null" | "?"
    )
}

fn grouped(whole: u64) -> String {
    let digits = whole.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// A value on an axis: three figures that matter, thousands grouped, and short once huge.
pub fn say(value: f32, unit: &str) -> String {
    let size = f64::from(value.abs());
    let figure = if !value.is_finite() {
        "?".to_owned()
    } else if size >= 1e15 {
        format!("{size:.1e}")
    } else if size >= 1e12 {
        format!("{}T", trimmed(size / 1e12, 1))
    } else if size >= 1e9 {
        format!("{}B", trimmed(size / 1e9, 1))
    } else if size >= 1e7 {
        format!("{}M", trimmed(size / 1e6, 1))
    } else if size >= 1000.0 {
        grouped(size.round() as u64)
    } else if size == 0.0 {
        "0".to_owned()
    } else {
        // Three figures that matter, however small.
        let places = (2 - size.log10().floor() as i32).clamp(0, 12) as usize;
        trimmed(size, places)
    };
    let sign = if value < 0.0 { "-" } else { "" };
    match unit {
        "" => format!("{sign}{figure}"),
        _ if unit.chars().all(|c| CURRENCY.contains(&c)) => format!("{sign}{unit}{figure}"),
        "%" => format!("{sign}{figure}%"),
        _ => format!("{sign}{figure} {unit}"),
    }
}

fn trimmed(value: f64, places: usize) -> String {
    let said = format!("{value:.places$}");
    if said.contains('.') {
        said.trim_end_matches('0').trim_end_matches('.').to_owned()
    } else {
        said
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scaled(cell: &str) -> Option<f64> {
        read(cell).map(|a| a.scaled)
    }

    #[test]
    fn a_cell_reads_as_an_amount_with_its_unit() {
        assert_eq!(scaled("1,240"), Some(1240.0));
        assert_eq!(scaled("$3.50"), Some(3.5));
        assert_eq!(scaled("-$4"), Some(-4.0));
        assert_eq!(scaled("$-4"), Some(-4.0));
        assert_eq!(scaled("**48%**"), Some(48.0));
        assert_eq!(scaled("<1%"), Some(1.0));
        assert_eq!(scaled("1e5"), Some(100_000.0));
        assert_eq!(scaled("1.2k"), Some(1200.0));
        assert_eq!(scaled("$1.5M"), Some(1_500_000.0));
        assert_eq!(scaled(".5"), Some(0.5));
        assert_eq!(read("12 runs").unwrap().kind, Kind::Other("runs".into()));
    }

    #[test]
    fn what_only_looks_like_a_number_is_not_one() {
        for cell in [
            "",
            "v2",
            "12:30",
            "3/5",
            "1.2.3",
            "1,5",
            "12,34",
            "3 runs of five",
            "2026-12-24",
            "-",
            "$",
            "abc",
        ] {
            assert_eq!(read(cell), None, "{cell}");
        }
    }

    #[test]
    fn units_of_one_kind_compare() {
        assert!(scaled("1.2 s") > scaled("900 ms"));
        assert!(scaled("1.5 GB") > scaled("900 MB"));
        assert!(scaled("2 min") > scaled("90 s"));
        assert_eq!(read("5 m").unwrap().kind, Kind::Time);
        assert_eq!(read("5 M").unwrap().kind, Kind::Plain);
    }

    #[test]
    fn an_axis_value_is_short_and_keeps_what_matters() {
        assert_eq!(say(0.001, "$"), "$0.001");
        assert_eq!(say(0.00234, ""), "0.00234");
        assert_eq!(say(48.0, "%"), "48%");
        assert_eq!(say(6.4, "s"), "6.4 s");
        assert_eq!(say(1_500_000.0, "tokens"), "1,500,000 tokens");
        assert_eq!(say(25_000_000.0, ""), "25M");
        assert_eq!(say(-3.5, "$"), "-$3.5");
        assert_eq!(say(0.0, "s"), "0 s");
        assert!(say(1e38, "").len() < 10);
    }
}
