import type { ActionItem, Meeting } from "./types";

// Works out which earlier meetings belong with the next one, so you walk in knowing
// what was left open. Everything here reads meetings already on this device.

const DATE_WORDS =
  /\b(mon|tues?|wed(nes)?|thu(rs)?|fri|sat(ur)?|sun)(day)?\b|\b(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sep(t(ember)?)?|oct(ober)?|nov(ember)?|dec(ember)?)\b|\b(weekly|bi-?weekly|monthly|daily|part|week|q[1-4])\b|[\d/:.,#()\-–—]+|\b(am|pm)\b/gi;

/** "Weekly AI Ops sync, Dec 14" and "AI Ops Sync #7" are the same series. */
export function seriesKey(title: string) {
  return title.toLowerCase().replace(DATE_WORDS, " ").replace(/\s+/g, " ").trim();
}

export type Prep = {
  title: string;
  at: Date | null;
  last: Meeting;
  count: number;
  open: { m: Meeting; a: ActionItem }[];
  decisions: string[];
  questions: string[];
};

function build(title: string, at: Date | null, before: Meeting[]): Prep {
  const last = before[0];
  return {
    title,
    at,
    last,
    count: before.length,
    open: before.flatMap((m) => (m.notes?.actions || []).filter((a) => !a.done && a.task.trim()).map((a) => ({ m, a }))),
    decisions: last.notes?.decisions?.slice(0, 3) || [],
    questions: last.notes?.openQuestions?.slice(0, 3) || [],
  };
}

export function nextPrep(meetings: Meeting[], now = new Date()): Prep | null {
  const done = meetings
    .filter((m) => m.notes && !m.titleIsAuto && seriesKey(m.title))
    .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
  const inSeries = (key: string) => done.filter((m) => seriesKey(m.title) === key);

  // A call on the schedule in the next 24 hours.
  const soon = meetings
    .filter((m) => m.status === "bot" && m.bot?.code === "scheduled" && m.bot.joinAt)
    .map((m) => ({ m, at: new Date(m.bot!.joinAt!) }))
    .filter(({ at }) => +at > +now - 10 * 60e3 && +at < +now + 864e5)
    .sort((a, b) => +a.at - +b.at);
  for (const { m, at } of soon) {
    const before = seriesKey(m.title) ? inSeries(seriesKey(m.title)) : [];
    if (before.length) return build(m.title, at, before);
  }

  // Or one that has met twice on this weekday and hasn't happened yet today.
  const seen = new Set<string>();
  for (const m of done) {
    const key = seriesKey(m.title);
    if (seen.has(key)) continue;
    seen.add(key);
    const before = inSeries(key);
    const last = new Date(before[0].createdAt);
    if (last.toDateString() === now.toDateString() || +now - +last > 16 * 864e5) continue;
    const sameDay = before.filter((x) => new Date(x.createdAt).getDay() === now.getDay());
    if (new Set(sameDay.map((x) => new Date(x.createdAt).toDateString())).size < 2) continue;
    const usual = new Date(sameDay[0].createdAt);
    const at = new Date(now);
    at.setHours(usual.getHours(), usual.getMinutes(), 0, 0);
    if (+now > +at + 30 * 60e3) continue;
    return build(before[0].title, at, before);
  }
  return null;
}
