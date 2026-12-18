//! Wall clock times in the person's own time zone, in the words a conversation shows them.

const MONTHS: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/// A moment as the local calendar has it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Local {
    pub year: i32,
    /// 0 for January.
    pub month: usize,
    pub day: u32,
    /// 0 for Sunday.
    pub weekday: usize,
    pub hour: u32,
    pub minute: u32,
    /// Days since the epoch on the local calendar: two moments on one local day share it.
    pub day_number: i64,
}

/// `unix` seconds on the local calendar, through the C library so daylight saving is right.
pub fn local(unix: i64) -> Local {
    let at = unix as libc::time_t;
    // SAFETY: localtime_r writes only into `tm`, which outlives the call.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    if unsafe { libc::localtime_r(&at, &mut tm) }.is_null() {
        return utc(unix);
    }
    Local {
        year: tm.tm_year + 1900,
        month: tm.tm_mon.clamp(0, 11) as usize,
        day: tm.tm_mday as u32,
        weekday: tm.tm_wday.clamp(0, 6) as usize,
        hour: tm.tm_hour as u32,
        minute: tm.tm_min as u32,
        day_number: (unix + tm.tm_gmtoff as i64).div_euclid(86_400),
    }
}

fn utc(unix: i64) -> Local {
    let days = unix.div_euclid(86_400);
    let secs = unix.rem_euclid(86_400);
    // Civil from days (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as usize;
    let year = (yoe + era * 400 + i64::from(month <= 2)) as i32;
    Local {
        year,
        month: month - 1,
        day,
        weekday: (days + 4).rem_euclid(7) as usize,
        hour: (secs / 3600) as u32,
        minute: (secs % 3600 / 60) as u32,
        day_number: days,
    }
}

/// "11:32 AM".
pub fn time_of_day(l: &Local) -> String {
    let h = match l.hour % 12 {
        0 => 12,
        h => h,
    };
    format!("{h}:{:02} {}", l.minute, if l.hour < 12 { "AM" } else { "PM" })
}

/// A conversation's day divider: "Today at 11:32 AM", "Yesterday at 9:05 PM", "Tuesday at …"
/// within the week, then the date, with the year once it is not this one.
pub fn day_divider(at: &Local, now: &Local) -> String {
    let time = time_of_day(at);
    match now.day_number - at.day_number {
        0 => format!("Today at {time}"),
        1 => format!("Yesterday at {time}"),
        2..=6 => format!("{} at {time}", WEEKDAYS[at.weekday]),
        _ if at.year == now.year => format!("{} {} at {time}", MONTHS[at.month], at.day),
        _ => format!("{} {}, {} at {time}", MONTHS[at.month], at.day, at.year),
    }
}

/// "Thursday, December 18, 2026 at 11:32 AM": the whole moment, for a tooltip.
pub fn full(at: &Local) -> String {
    format!("{}, {} {}, {} at {}", WEEKDAYS[at.weekday], MONTHS[at.month], at.day, at.year, time_of_day(at))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(day_number: i64, weekday: usize, hour: u32, minute: u32) -> Local {
        Local { year: 2026, month: 11, day: 18, weekday, hour, minute, day_number }
    }

    #[test]
    fn times_read_on_a_twelve_hour_clock() {
        assert_eq!(time_of_day(&at(0, 4, 0, 5)), "12:05 AM");
        assert_eq!(time_of_day(&at(0, 4, 11, 32)), "11:32 AM");
        assert_eq!(time_of_day(&at(0, 4, 12, 0)), "12:00 PM");
        assert_eq!(time_of_day(&at(0, 4, 23, 59)), "11:59 PM");
    }

    #[test]
    fn a_divider_names_the_day_as_a_person_would() {
        let now = at(100, 4, 15, 0);
        assert_eq!(day_divider(&at(100, 4, 11, 32), &now), "Today at 11:32 AM");
        assert_eq!(day_divider(&at(99, 3, 21, 5), &now), "Yesterday at 9:05 PM");
        assert_eq!(day_divider(&at(96, 0, 9, 0), &now), "Sunday at 9:00 AM");
        let long_ago = Local { month: 1, day: 3, ..at(80, 2, 9, 0) };
        assert_eq!(day_divider(&long_ago, &now), "February 3 at 9:00 AM");
        let last_year = Local { year: 2025, ..long_ago };
        assert_eq!(day_divider(&last_year, &now), "February 3, 2025 at 9:00 AM");
        assert_eq!(full(&at(100, 4, 11, 32)), "Thursday, December 18, 2026 at 11:32 AM");
    }

    #[test]
    fn utc_fallback_matches_the_calendar() {
        // 2026-12-18T11:32:00Z, a Friday.
        let l = utc(1_797_593_520);
        assert_eq!((l.year, l.month, l.day, l.hour, l.minute, l.weekday), (2026, 11, 18, 11, 32, 5));
    }
}
