//! A table read as the data of a chart.

use std::fmt;

use crate::Table;
use crate::amount::{self, Amount, Kind};

/// Points past this are too many to tell apart at a message's width.
pub const MOST_POINTS: usize = 60;
pub const MOST_SERIES: usize = 6;

/// What a column holds.
pub struct Column {
    /// The kind every amount in it shares, when every cell that says something is an amount.
    pub kind: Option<Kind>,
    /// The unit as written, when every amount was written in the same one.
    pub unit: Option<String>,
}

/// `unsettled` leaves the last row out: a cell still arriving reads as words for a moment.
pub fn column(table: &Table, c: usize, unsettled: bool) -> Column {
    let rows = &table.rows[..table.rows.len().saturating_sub(usize::from(unsettled))];
    let amounts: Option<Vec<Amount>> = rows
        .iter()
        .filter_map(|r| r.get(c))
        .filter(|cell| !amount::blank(cell))
        .map(|cell| amount::read(cell))
        .collect();
    let Some(amounts) = amounts.filter(|amounts| !amounts.is_empty()) else {
        return Column {
            kind: None,
            unit: None,
        };
    };
    let first = &amounts[0];
    Column {
        kind: amounts
            .iter()
            .all(|a| a.kind == first.kind)
            .then(|| first.kind.clone()),
        unit: amounts
            .iter()
            .all(|a| a.unit == first.unit)
            .then(|| first.unit.clone()),
    }
}

pub struct Series {
    pub name: String,
    /// Not a number where the table has nothing, which a chart leaves as a gap.
    pub values: Vec<f32>,
    pub unit: String,
}

/// Why a table is shown as a table and not as a chart.
#[derive(Clone, Debug, PartialEq)]
pub enum NotAChart {
    NoRows,
    NoSeries,
    TooManyPoints,
    TooManySeries,
    /// The column of this name is not all numbers in one unit.
    NotNumbers(String),
}

impl fmt::Display for NotAChart {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            NotAChart::NoRows => write!(f, "it has no rows"),
            NotAChart::NoSeries => write!(
                f,
                "it needs a first column of names and at least one column of numbers"
            ),
            NotAChart::TooManyPoints => write!(f, "it has more than {MOST_POINTS} rows"),
            NotAChart::TooManySeries => {
                write!(f, "it has more than {MOST_SERIES} columns of numbers")
            }
            NotAChart::NotNumbers(name) => write!(
                f,
                "every cell under \"{name}\" has to be a number in the same unit"
            ),
        }
    }
}

/// A table as a chart: the first column names each point and every other column is a series
/// written in one unit. A chart of part of a table would leave out what was written, so a
/// table that does not fit is not one.
pub fn series(table: &Table) -> Result<(Vec<String>, Vec<Series>), NotAChart> {
    let columns = table.headers.len();
    if table.rows.is_empty() {
        return Err(NotAChart::NoRows);
    }
    if columns < 2 {
        return Err(NotAChart::NoSeries);
    }
    if table.rows.len() > MOST_POINTS {
        return Err(NotAChart::TooManyPoints);
    }
    if columns > MOST_SERIES + 1 {
        return Err(NotAChart::TooManySeries);
    }
    let names = table
        .rows
        .iter()
        .map(|r| r.first().cloned().unwrap_or_default())
        .collect();
    let series = (1..columns)
        .map(|c| {
            let name = table.headers[c].clone();
            let Some(unit) = column(table, c, false).unit else {
                return Err(NotAChart::NotNumbers(name));
            };
            let values = table
                .rows
                .iter()
                .map(|r| {
                    r.get(c)
                        .and_then(|cell| amount::read(cell))
                        .map_or(f32::NAN, |a| a.written as f32)
                })
                .collect();
            Ok(Series { name, values, unit })
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok((names, series))
}
