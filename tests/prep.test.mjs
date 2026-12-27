import test from "node:test";
import assert from "node:assert/strict";
import { nextPrep, seriesKey } from "../src/lib/prep.ts";

const mk = (id, title, createdAt, extra = {}) => ({
  id, title, titleIsAuto: false, createdAt, status: "ready",
  notes: { summary: "s", actions: [{ id: id + "a", task: "Send the draft", done: false }], decisions: ["Ship Friday"], openQuestions: [], keyPoints: [], outline: [], topics: [] },
  ...extra,
});

test("groups a repeating meeting whatever date is in its title", () => {
  assert.equal(seriesKey("Weekly AI Ops Sync, Dec 14"), seriesKey("AI Ops sync #7"));
  assert.notEqual(seriesKey("AI Ops sync"), seriesKey("Budget review"));
});

test("a scheduled call brings back the last one and what is still open", () => {
  const now = new Date("2026-12-28T09:00:00");
  const list = [
    mk("1", "AI Ops Sync", "2026-12-14T10:00:00"),
    mk("2", "AI Ops Sync Dec 21", "2026-12-21T10:00:00"),
    { id: "3", title: "AI Ops sync", titleIsAuto: false, createdAt: now.toISOString(), status: "bot", bot: { code: "scheduled", joinAt: "2026-12-28T10:00:00" } },
  ];
  const p = nextPrep(list, now);
  assert.equal(p.last.id, "2");
  assert.equal(p.open.length, 2);
  assert.deepEqual(p.decisions, ["Ship Friday"]);
});

test("a meeting that met twice on Mondays shows on Monday morning only", () => {
  const list = [mk("1", "Team standup", "2026-12-14T10:00:00"), mk("2", "Team standup", "2026-12-21T10:00:00")];
  assert.equal(nextPrep(list, new Date("2026-12-28T08:00:00"))?.count, 2);
  assert.equal(nextPrep(list, new Date("2026-12-28T15:00:00")), null);
  assert.equal(nextPrep(list, new Date("2026-12-29T08:00:00")), null);
});

test("untitled recordings never count as a series", () => {
  const list = ["2026-12-14T10:00:00", "2026-12-21T10:00:00"].map((d, i) => mk(String(i), "Recording", d, { titleIsAuto: true }));
  assert.equal(nextPrep(list, new Date("2026-12-28T08:00:00")), null);
});
