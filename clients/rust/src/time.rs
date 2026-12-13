//! Minimal ISO-8601 UTC timestamps with millisecond precision.
//!
//! Bydel's storage format uses `YYYY-MM-DDTHH:MM:SS.mmmZ`. Parsing and formatting
//! it here keeps the crate free of a calendar dependency and makes the wire and
//! storage representation exactly reproducible.

pub(crate) const MS_PER_DAY: i64 = 86_400_000;

/// Parse an ISO-8601 timestamp into Unix epoch milliseconds.
///
/// Accepts a `T` or space separator, an optional fractional second (extra digits
/// are truncated), and `Z`, `+HH:MM`, `+HHMM` or a missing offset (treated as
/// UTC). Returns `None` for anything that is not a complete, valid timestamp.
pub(crate) fn parse(value: &str) -> Option<i64> {
    let text = value.trim();
    let bytes = text.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    if bytes[4] != b'-' || bytes[7] != b'-' || bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    if !matches!(bytes[10], b'T' | b't' | b' ') {
        return None;
    }

    let year = digits(&bytes[0..4])?;
    let month = digits(&bytes[5..7])?;
    let day = digits(&bytes[8..10])?;
    let hour = digits(&bytes[11..13])?;
    let minute = digits(&bytes[14..16])?;
    let second = digits(&bytes[17..19])?;

    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }
    if hour > 23 || minute > 59 || second > 60 {
        return None;
    }

    let mut index = 19;
    let mut millis = 0_i64;
    if index < bytes.len() && bytes[index] == b'.' {
        index += 1;
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == start {
            return None;
        }
        let fraction = &text[start..index];
        let mut padded = String::with_capacity(3);
        padded.push_str(&fraction[..fraction.len().min(3)]);
        while padded.len() < 3 {
            padded.push('0');
        }
        millis = padded.parse().ok()?;
    }

    let offset_minutes = if index == bytes.len() {
        0
    } else if matches!(bytes[index], b'Z' | b'z') {
        if index + 1 != bytes.len() {
            return None;
        }
        0
    } else if matches!(bytes[index], b'+' | b'-') {
        let sign = if bytes[index] == b'-' { -1 } else { 1 };
        let rest = &text[index + 1..];
        let (hours, minutes) = match rest.len() {
            2 => (digits(rest.as_bytes())?, 0),
            4 => (
                digits(&rest.as_bytes()[0..2])?,
                digits(&rest.as_bytes()[2..4])?,
            ),
            5 if rest.as_bytes()[2] == b':' => (
                digits(&rest.as_bytes()[0..2])?,
                digits(&rest.as_bytes()[3..5])?,
            ),
            _ => return None,
        };
        if hours > 23 || minutes > 59 {
            return None;
        }
        sign * (hours * 60 + minutes)
    } else {
        return None;
    };

    let days = days_from_civil(year, month, day);
    let seconds = days * 86_400 + hour * 3_600 + minute * 60 + second.min(59);
    Some(seconds * 1_000 + millis - offset_minutes * 60_000)
}

/// Format Unix epoch milliseconds as `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub(crate) fn format(ms: i64) -> String {
    let days = ms.div_euclid(MS_PER_DAY);
    let remainder = ms.rem_euclid(MS_PER_DAY);
    let (year, month, day) = civil_from_days(days);
    let hour = remainder / 3_600_000;
    let minute = remainder % 3_600_000 / 60_000;
    let second = remainder % 60_000 / 1_000;
    let millis = remainder % 1_000;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn digits(bytes: &[u8]) -> Option<i64> {
    if bytes.is_empty() || !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let mut value = 0_i64;
    for byte in bytes {
        value = value * 10 + i64::from(byte - b'0');
    }
    Some(value)
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

// Howard Hinnant's civil calendar algorithms, which work for dates before 1970 too.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_prime = (month + 9) % 12;
    let day_of_year = (153 * month_prime + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let days = days + 719_468;
    let era = if days >= 0 { days } else { days - 146_096 } / 146_097;
    let day_of_era = days - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = if month_prime < 10 {
        month_prime + 3
    } else {
        month_prime - 9
    };
    (if month <= 2 { year + 1 } else { year }, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_storage_format() {
        assert_eq!(parse("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse("2026-06-01T12:00:00.000Z"), Some(1_780_315_200_000));
        assert_eq!(parse("2026-06-01T12:00:00Z"), Some(1_780_315_200_000));
        assert_eq!(parse("2026-06-01T12:00:00.1Z"), Some(1_780_315_200_100));
    }

    #[test]
    fn parses_offsets() {
        assert_eq!(
            parse("2026-06-01T14:00:00+02:00"),
            parse("2026-06-01T12:00:00Z")
        );
        assert_eq!(
            parse("2026-06-01T10:00:00-0200"),
            parse("2026-06-01T12:00:00Z")
        );
    }

    #[test]
    fn rejects_garbage() {
        for value in [
            "",
            "not-a-date",
            "2026-13-01T00:00:00.000Z",
            "2026-02-30T00:00:00.000Z",
            "2026-06-01T24:00:00.000Z",
            "2026-06-01T12:00:00.000+99:00",
        ] {
            assert_eq!(parse(value), None, "{value}");
        }
    }

    #[test]
    fn formats_round_trip() {
        for value in [
            "1970-01-01T00:00:00.000Z",
            "1969-12-31T23:59:59.999Z",
            "2026-06-01T12:00:05.123Z",
            "2100-12-31T23:59:59.000Z",
        ] {
            let ms = parse(value).expect(value);
            assert_eq!(format(ms), value);
        }
    }

    #[test]
    fn handles_negative_epoch() {
        let ms = parse("1969-12-31T23:59:59.000Z").unwrap();
        assert_eq!(ms, -1_000);
        assert_eq!(format(ms), "1969-12-31T23:59:59.000Z");
    }
}
