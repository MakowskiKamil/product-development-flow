// Periods as typed on the command line (`flow load`, `flow report`), and local times as
// both print them. Days are local (TZ).

import { fail } from "./fail.mjs";

export const DAY_MS = 24 * 60 * 60 * 1000;

// For the fix line of a caller's refusal.
export const PERIODS = "periods: today | yesterday | <n>d | YYYY-MM-DD | YYYY-MM | YYYY-MM-DD..YYYY-MM-DD";

// Local midnight at the start of a day, as an epoch instant. undefined when the calendar
// has no such day: Date would silently turn February 30th into March 2nd.
function dayStart(year, month, day) {
  const date = new Date(year, month - 1, day);
  const exists = date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
  return exists ? date.getTime() : undefined;
}

// Local midnight `offset` days after the day that holds `instant`. Calendar days and not
// 24-hour steps: a day with a clock change has 23 or 25 hours.
function midnight(instant, offset) {
  const date = new Date(instant);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime();
}

// Each form of a period: what it looks like, and its first and last instant. A handler
// returns undefined for a text that has the form but names no period (2026-13, 0d).
const PERIOD_FORMS = [
  [/^today$/, (now) => ({ from: midnight(now, 0), to: midnight(now, 1) - 1 })],
  [/^yesterday$/, (now) => ({ from: midnight(now, -1), to: midnight(now, 0) - 1 })],
  // WHY the 0: a huge n would leave the range of Date, and nothing flow reads is older than 1970.
  [/^(\d+)d$/, (now, n) => (Number(n) >= 1 ? { from: Math.max(0, now - Number(n) * DAY_MS), to: now } : undefined)],
  [/^(\d{4})-(\d{2})-(\d{2})$/, (now, ...date) => days(date, date)],
  [
    /^(\d{4})-(\d{2})$/,
    (now, year, month) => {
      const from = dayStart(Number(year), Number(month), 1);
      return from === undefined ? undefined : { from, to: new Date(Number(year), Number(month), 1).getTime() - 1 };
    },
  ],
  [/^(\d{4})-(\d{2})-(\d{2})\.\.(\d{4})-(\d{2})-(\d{2})$/, (now, ...dates) => days(dates.slice(0, 3), dates.slice(3))],
];

function days(first, last) {
  const from = dayStart(...first.map(Number));
  const lastStart = dayStart(...last.map(Number));
  if (from === undefined || lastStart === undefined || from > lastStart) return undefined;
  return { from, to: midnight(lastStart, 1) - 1 };
}

// text → { from, to }: epoch milliseconds, both inside the period.
// now: an epoch instant. fix: the refusal's fix line, which names what the caller takes.
export function parsePeriod(text, now, fix) {
  for (const [regex, handler] of PERIOD_FORMS) {
    const match = text.match(regex);
    const period = match && handler(now, ...match.slice(1));
    if (period) return period;
  }
  return fail(`${JSON.stringify(text)} is neither a period nor a command`, fix);
}

// An epoch instant as YYYY-MM-DD, local.
export function localDate(time) {
  const date = new Date(time);
  return [String(date.getFullYear()).padStart(4, "0"), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
}

// An epoch instant as YYYY-MM-DD HH:MM, local.
export function localMinute(time) {
  const date = new Date(time);
  return `${localDate(time)} ${[date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":")}`;
}

// An ISO timestamp as an epoch instant; undefined for a text that is none, and without one.
export const timeOf = (text) => (Number.isNaN(Date.parse(text)) ? undefined : Date.parse(text));
