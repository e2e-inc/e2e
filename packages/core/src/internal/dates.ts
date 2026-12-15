/** Date and clock-time patterns. */

/** A month by name or abbreviation, with or without a trailing period. */
const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?`;

/** A day of the month (1-31), with an optional English ordinal suffix (st, nd, rd, th). */
const DAY = String.raw`\d{1,2}(?:st|nd|rd|th)?`;

/** An ISO 8601 calendar date (`YYYY-MM-DD`). */
export const ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/;

/** A clock time (`HH:MM` or `HH:MM:SS`), also with am or pm written against it (`5:42pm`); the match is the digits alone. */
export const CLOCK_TIME = /\b\d{1,2}:\d{2}(?::\d{2})?(?=\b|[ap]\.?m\b)/i;

/** A month followed by day with optional year (e.g. `October 26th`, `Sep 8, 2026`). */
export const MONTH_DAY_DATE = new RegExp(String.raw`\b${MONTH}\s+${DAY}(?:,?\s+\d{4})?\b`, 'i');

/** A day followed by month with optional year (e.g. `3rd October`, `26th Oct 2026`). */
export const DAY_MONTH_DATE = new RegExp(String.raw`\b${DAY}\s+${MONTH}(?:,?\s+\d{4})?\b`, 'i');

/** A month of the year as a number (1-12), with or without a leading zero. */
const MONTH_NUMBER = String.raw`(?:0?[1-9]|1[0-2])`;

/** A day of the month as a number (1-31), with or without a leading zero. */
const DAY_NUMBER = String.raw`(?:0?[1-9]|[12]\d|3[01])`;

/** A four-digit year in the 1900s or 2000s, the years a date on screen falls in. */
const YEAR = String.raw`(?:19|20)\d{2}`;

/** The separator a year-last date repeats between its parts: `/`, `-`, or `.` with an optional space. */
const SEPARATOR = String.raw`\/|\.\s?|-`;

/** Year, month, day with `/` or a spaced `. ` between them (`2026/11/15`, `2026. 11. 15`). */
const YEAR_FIRST = String.raw`${YEAR}(?<ymd>\/|\.\s)${MONTH_NUMBER}\k<ymd>${DAY_NUMBER}`;

/** Year, month, day with bare dots, only before a final period that no ASCII word character follows (`2026.11.15.`). */
const YEAR_FIRST_COMPACT = String.raw`${YEAR}\.${MONTH_NUMBER}\.${DAY_NUMBER}(?=\.(?!\w))`;

/** Day and month in either order, then the year (`15.11.2026`, `11/15/2026`). */
const YEAR_LAST = String.raw`(?:${DAY_NUMBER}(?<dmy>${SEPARATOR})${MONTH_NUMBER}\k<dmy>|${MONTH_NUMBER}(?<mdy>${SEPARATOR})${DAY_NUMBER}\k<mdy>)${YEAR}`;

/**
 * A numeric date with a four-digit year, year first (`2026/11/15`, Korean
 * `2026. 11. 15.`) or year last (`15.11.2026`, Czech `15. 11. 2026`, `11/15/2026`,
 * Dutch `15-11-2026`). A compact year-first dotted date needs a final
 * period that no ASCII word character follows, to distinguish it from a
 * version like `2024.10.1` or a file name like `2024.10.1.zip`.
 * It checks both edges of the whole number, so the date-like run inside a
 * longer value (`v1.2026.11.15`, `2024.10.1.3`, `2024/10/1/3`, `2026/11/15abc`)
 * is not one. The parts have to be a real month, day and year, so a build
 * number (`1.42.1234`) or a phone number (`12-34-5678`) is not one either.
 */
export const NUMERIC_DATE = new RegExp(String.raw`(?<![\w./-])(?:${YEAR_FIRST}|${YEAR_FIRST_COMPACT}|${YEAR_LAST})(?![./-]?\d|\w)`);

/**
 * A Chinese, Japanese or Korean month and day, with or without the year
 * before it (`11月15日`, `2026年11月15日`, `11月15号`, `2026년 11월 15일`). The year is part
 * of the match, so a date in the next year reads the same. It anchors on the
 * digits, since `\b` does not fire next to these characters.
 */
export const CJK_DATE = /(?<!\d)(?:\d{4}\s*[年년]\s*)?\d{1,2}\s*[月월]\s*\d{1,2}\s*[日号號일]/;

/** A Chinese, Japanese or Korean clock time (`12時30分`, `12时30分`, `3点30分`, `12시 30분`). */
export const CJK_TIME = /(?<!\d)\d{1,2}\s*[時时点點시]\s*\d{1,2}\s*[分분]/;
