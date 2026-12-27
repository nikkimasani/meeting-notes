import { useMemo, useState } from "react";
import {
  Search,
  Upload,
  Star,
  History,
  AudioLines,
  CircleAlert,
  Bot,
  CalendarClock,
  ChevronRight,
  Download,
  ListChecks,
  Highlighter,
  Mic,
} from "lucide-react";
import { Soundscape } from "./Soundscape";
import { BotSheet } from "./BotSheet";
import { ExportSheet } from "./ExportSheet";
import { SignInBanner } from "./SignIn";
import { store, useMeetings } from "../lib/store";
import { findRecordings } from "../lib/recovery";
import { importFile } from "../lib/importer";
import { botLabel, cancelBot } from "../lib/bot";
import type { Meeting } from "../lib/types";
import { nextPrep, type Prep } from "../lib/prep";
import {
  AvatarStack,
  SourceBadge,
  Waveform,
  clock,
  dayLabel,
  go,
  minutes,
  statusText,
  timeOf,
  toast,
  useImportProgress,
  usePieceStats,
  useTick,
} from "./kit";
import { useRecorder } from "./Rail";
import { TaskRow } from "./Tasks";

const ACCEPT = "audio/*,video/*,.m4a,.mp3,.wav,.mp4,.mov,.webm";

const needsAttention = (m: Meeting) => m.status === "error" || m.status === "needs_audio_processing";

export function Home() {
  const meetings = useMeetings();
  const [scanning, setScanning] = useState(false);
  const [report, setReport] = useState("");
  async function recover() {
    setScanning(true);
    try {
      const n = await findRecordings();
      setFilter("all");
      setQuery("");
      setReport(
        n
          ? "Restored or repaired " + n + " meeting(s). Export a backup now."
          : "No additional recordings found on " +
              location.hostname +
              ". Try the original device, browser, Home Screen app or Toolbox where you recorded. Keep site data intact.",
      );
    } catch (e: any) {
      setReport("Scan incomplete. " + e.message);
    } finally {
      setScanning(false);
    }
  }
  const rec = useRecorder();
  const [query, setQuery] = useState("");

  const [filter, setFilter] = useState<"all" | "starred" | "tasks" | "calls" | "attention">("all");
  const [bot, setBot] = useState<null | "now" | "later">(null);
  const [exportOpen, setExportOpen] = useState(false);
  useTick(30_000);

  const past = useMemo(() => meetings.filter((m) => !(m.status === "bot" && m.bot?.code === "scheduled")), [meetings]);
  const scheduled = useMemo(
    () =>
      meetings
        .filter((m) => m.status === "bot" && m.bot?.code === "scheduled")
        .sort((a, b) => +new Date(a.bot?.joinAt || a.createdAt) - +new Date(b.bot?.joinAt || b.createdAt)),
    [meetings],
  );
  const liveBots = meetings.filter((m) => m.status === "bot" && m.bot && m.bot.code !== "scheduled");

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return past.filter((m) => {
      if (filter === "attention" && !needsAttention(m)) return false;
      if (filter === "starred" && !m.starred) return false;
      if (filter === "tasks" && !m.notes?.actions.some((a) => !a.done)) return false;
      if (filter === "calls" && m.source !== "bot") return false;
      if (!q) return true;
      return (
        m.title.toLowerCase().includes(q) ||
        (m.notes?.summary || "").toLowerCase().includes(q) ||
        m.tags.some((t) => t.toLowerCase().includes(q)) ||
        m.segments.some((s) => s.text.toLowerCase().includes(q)) ||
        Object.values(m.speakers).some((n) => n.toLowerCase().includes(q)) ||
        m.userNotes.toLowerCase().includes(q)
      );
    });
  }, [past, query, filter]);

  const groups = useMemo(() => {
    const out: [string, Meeting[]][] = [];
    for (const m of visible) {
      const label = dayLabel(m.createdAt);
      const last = out[out.length - 1];
      if (last && last[0] === label) last[1].push(m);
      else out.push([label, [m]]);
    }
    return out;
  }, [visible]);

  const openTasks = useMemo(
    () =>
      past.flatMap((m) => (m.notes?.actions || []).filter((a) => !a.done && a.task.trim()).map((a) => ({ m, a }))).slice(0, 4),
    [past],
  );
  const openCount = past.reduce((n, m) => n + (m.notes?.actions.filter((a) => !a.done && a.task.trim()).length || 0), 0);
  const week = past.filter((m) => Date.now() - +new Date(m.createdAt) < 7 * 864e5);
  const weekSec = week.reduce((n, m) => n + m.duration, 0);
  const attention = past.filter(needsAttention).length;

  const onImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 4 * 1024 * 1024 * 1024) return toast("That file is over 4 GB. Trim it and try again.", "error");
    const id = await importFile(file);
    toast("Importing — transcription starts in a moment");
    go("m/" + id + "?tab=transcript");
  };

  const prep = nextPrep(meetings);

  const today = new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });

  return (
    <div className="home">
      <header className="library-head">
        <div className="home-brand">
          <img src="recapp.svg" alt="" />
          Recapp
        </div>
        <span className="today">{today}</span>
        <button className="export-library" onClick={() => setExportOpen(true)} disabled={!past.length}>
          <Download size={17} /> Export all
        </button>
      </header>
      <section className="studio">
        <Soundscape />
        <h1>My meetings</h1>
        <p>
          {week.length
            ? `${week.length} meeting${week.length === 1 ? "" : "s"} · ${minutes(weekSec)} in the last 7 days`
            : "Record a conversation or bring in a file."}
        </p>
        <button className="studio-record" onClick={() => go("record")}>
          <Mic />
          {rec.state === "idle" ? "Record" : "Return to recording"}
        </button>
        <div className="studio-actions">
          <button onClick={() => document.getElementById("audio-import")?.click()}>
            <Upload />
            Import
          </button>
          <input hidden id="audio-import" type="file" accept={ACCEPT} onChange={onImport} />
          <button onClick={() => setBot("now")}>
            <Bot />
            Notetaker
          </button>
          <button onClick={() => setBot("later")}>
            <CalendarClock />
            Schedule
          </button>
        </div>
      </section>

      <div className="home-grid">
        <div className="home-main">
          <SignInBanner>Sign in to turn recordings into transcripts and notes. You can still record while signed out.</SignInBanner>
          {(rec.state !== "idle" || liveBots.length > 0) && (
            <section className="sec sec-live">
              <h2 className="sec-title">Happening now</h2>
              {rec.state !== "idle" && <LiveRecordingCard />}
              {liveBots.map((m) => (
                <LiveBotCard key={m.id} m={m} />
              ))}
            </section>
          )}

          {prep && rec.state === "idle" && <PrepCard prep={prep} />}

          <section className="sec sec-meetings">
            <div className="sec-head">
              <h2 className="sec-title">
                Library <span>{past.length}</span>
              </h2>
              <button className="recover" disabled={scanning || rec.state !== "idle"} onClick={recover}>
                <History size={16} />
                {scanning ? "Looking…" : "Find recordings"}
              </button>
            </div>
            {past.length > 0 && (
              <div className="search library-search">
                <Search />
                <input
                  type="search"
                  placeholder="Search your meetings"
                  autoFocus={new URLSearchParams(location.search).get("focus") === "search"}
                  aria-label="Search meetings"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
            )}
            {report && (
              <p role="status" className="quiet-note">
                {report}
              </p>
            )}
            {past.length > 0 && (
              <div className="filters" role="group" aria-label="Filter">
                {(
                  [
                    ["all", "All"],
                    ["attention", "Needs attention" + (attention ? " · " + attention : "")],
                    ["starred", "Starred"],
                    ["tasks", "Open tasks"],
                    ["calls", "From calls"],
                  ] as const
                ).map(
                  ([k, label]) =>
                    (k !== "attention" || attention > 0 || filter === k) && (
                      <button
                        key={k}
                        data-filter={k}
                        aria-pressed={filter === k}
                        className={filter === k ? "on" : ""}
                        onClick={() => setFilter(k)}
                      >
                        {label}
                      </button>
                    ),
                )}
                <select
                  className="more-filters"
                  aria-label="More meeting filters"
                  value={filter === "attention" ? "all" : filter}
                  onChange={(e) => setFilter(e.target.value as typeof filter)}
                >
                  <option value="all">{filter === "all" || filter === "attention" ? "More" : "All meetings"}</option>
                  <option value="starred">Starred</option>
                  <option value="tasks">Open tasks</option>
                  <option value="calls">From calls</option>
                </select>
              </div>
            )}
            {groups.length ? (
              groups.map(([label, list]) => (
                <div key={label} className="day">
                  <h3 className="day-label">{label}</h3>
                  <div className="rows">
                    {list.map((m) => (
                      <MeetingRow key={m.id} m={m} query={query} />
                    ))}
                  </div>
                </div>
              ))
            ) : past.length ? (
              <p className="quiet-note">
                No matching meetings.{" "}
                <button
                  className="link-btn"
                  onClick={() => {
                    setFilter("all");
                    setQuery("");
                  }}
                >
                  Clear filters
                </button>
              </p>
            ) : (
              <div className="blank-library">
                <div>
                  <AudioLines size={30} />
                </div>
                <h3>No meetings yet</h3>
                <p>Use the microphone to record. Your audio, transcript and notes will appear here.</p>
              </div>
            )}
          </section>
        </div>

        <aside className="home-side">
          <section className={`sec sec-upcoming card ${scheduled.length ? "" : "no-items"}`}>
            <div className="sec-head">
              <h2 className="sec-title">Upcoming calls</h2>
              <CalendarClock size={19} />
            </div>
            {scheduled.length ? (
              <ul className="upcoming">
                {scheduled.map((m) => (
                  <UpcomingRow key={m.id} m={m} />
                ))}
              </ul>
            ) : (
              <p className="quiet-note">No calls scheduled. Choose Schedule to add a Teams, Zoom or Meet link.</p>
            )}
          </section>

          <section className={`sec sec-tasks card ${openTasks.length ? "" : "no-items"}`}>
            <div className="sec-head">
              <h2 className="sec-title">Action items{openCount ? " · " + openCount : ""}</h2>
              <button className="link-btn" onClick={() => go("tasks")}>
                See all <ChevronRight />
              </button>
            </div>
            {openTasks.length ? (
              <ul className="task-list">
                {openTasks.map(({ m, a }) => (
                  <TaskRow key={a.id} m={m} a={a} />
                ))}
              </ul>
            ) : (
              <p className="quiet-note">
                {past.some((m) => m.notes?.actions.length)
                  ? "All caught up — nothing open."
                  : "Tasks from your meeting summaries will appear here."}
              </p>
            )}
          </section>
        </aside>
      </div>

      <BotSheet open={bot !== null} mode={bot || "now"} onClose={() => setBot(null)} />
      <ExportSheet open={exportOpen} onClose={() => setExportOpen(false)} meetings={past} />
    </div>
  );
}

function PrepCard({ prep }: { prep: Prep }) {
  const { last, open } = prep;
  return (
    <section className="sec card prep">
      <h2>Before {prep.title}</h2>
      <p className="prep-when quiet-note">
        {prep.at ? `${dayLabel(prep.at.toISOString())} at ${timeOf(prep.at.toISOString())}. ` : ""}Last met{" "}
        {new Date(last.createdAt).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })}.
      </p>
      {open.length > 0 && (
        <>
          <h3>Still open</h3>
          <ul className="task-list">
            {open.slice(0, 5).map(({ m, a }) => (
              <TaskRow key={m.id + a.id} m={m} a={a} />
            ))}
          </ul>
        </>
      )}
      {prep.decisions.length > 0 && (
        <>
          <h3>Decided last time</h3>
          <ul>
            {prep.decisions.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        </>
      )}
      {prep.questions.length > 0 && (
        <>
          <h3>Left unanswered</h3>
          <ul>
            {prep.questions.map((q) => (
              <li key={q}>{q}</li>
            ))}
          </ul>
        </>
      )}
      {!open.length && !prep.decisions.length && !prep.questions.length && <p className="prep-sum">{last.notes?.summary}</p>}
      <button className="link-btn" onClick={() => go("m/" + last.id)}>
        Read last time’s notes <ChevronRight />
      </button>
    </section>
  );
}

function LiveRecordingCard() {
  const rec = useRecorder();
  const m = rec.meetingId ? store.get(rec.meetingId) : undefined;
  return (
    <button className="live-card" onClick={() => go("record")}>
      <div className="lc-top">
        <span className="src src-mic">
          <i />
          In person
        </span>
        <span className={`live-pill ${rec.state === "paused" ? "paused" : ""}`}>
          <i />
          {rec.state === "paused" ? "PAUSED" : "LIVE"}
        </span>
      </div>
      <b className="lc-title">{m?.title || "New recording"}</b>
      <div className="lc-bottom">
        <span className="mono">{clock(rec.elapsed)}</span>
        <span className="eq" aria-hidden="true">
          {Array.from({ length: 14 }, (_, i) => (
            <i key={i} style={{ animationDelay: `${(i * 0.13) % 1}s` }} />
          ))}
        </span>
        <span className="lc-open">
          Open <ChevronRight />
        </span>
      </div>
    </button>
  );
}

function LiveBotCard({ m }: { m: Meeting }) {
  const l = botLabel(m.bot!);
  const recording = m.bot!.code === "in_call_recording";
  return (
    <button className={`live-card ${l.tone === "warn" ? "warn" : ""}`} onClick={() => go("m/" + m.id)}>
      <div className="lc-top">
        <SourceBadge m={m} />
        {recording ? (
          <span className="live-pill">
            <i />
            LIVE
          </span>
        ) : (
          <span className="live-pill wait">{l.tone === "warn" ? "ACTION NEEDED" : "JOINING"}</span>
        )}
      </div>
      <b className="lc-title">{m.title}</b>
      <div className="lc-bottom">
        <span>{l.text}</span>
        <span className="lc-open">
          Open <ChevronRight />
        </span>
      </div>
    </button>
  );
}

function UpcomingRow({ m }: { m: Meeting }) {
  const at = new Date(m.bot?.joinAt || m.createdAt);
  return (
    <li className="up-row">
      <button className="up-when" onClick={() => go("m/" + m.id)}>
        <small>{at.toLocaleDateString(undefined, { weekday: "short" }).toUpperCase()}</small>
        <b className="mono">{at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</b>
      </button>
      <button className="up-main" onClick={() => go("m/" + m.id)}>
        <b>{m.title}</b>
        <span>
          <SourceBadge m={m} /> · {dayLabel(at.toISOString())}
        </span>
      </button>
      <button
        className="switch on"
        role="switch"
        aria-checked="true"
        aria-label="Notetaker will join — turn off to cancel"
        title="Notetaker will join. Turn off to cancel."
        onClick={() => {
          if (!confirm(`Cancel the notetaker for “${m.title}”?`)) return;
          cancelBot(m)
            .then(() => toast("Notetaker cancelled"))
            .catch((e) => toast(e.message, "error"));
        }}
      >
        <i />
      </button>
    </li>
  );
}

function MeetingRow({ m, query }: { m: Meeting; query: string }) {
  const stats = usePieceStats(m);
  const importing = useImportProgress(m.id);
  const status = statusText(m, stats, importing);
  const match = query.trim() ? m.segments.find((s) => s.text.toLowerCase().includes(query.trim().toLowerCase())) : undefined;
  const open = m.notes?.actions.filter((a) => !a.done && a.task.trim()).length || 0;
  const hl = m.segments.filter((s) => s.highlight).length;
  const snippet = match
    ? `“…${excerpt(match.text, query)}…”`
    : m.notes?.summary ||
      m.segments
        .slice(0, 2)
        .map((s) => s.text)
        .join(" ");
  return (
    <button className={`row ${needsAttention(m) ? "attention" : ""}`} onClick={() => go("m/" + m.id)}>
      <span className="file-symbol">
        {needsAttention(m) ? <CircleAlert /> : m.source === "bot" ? <Bot /> : m.source === "import" ? <Upload /> : <AudioLines />}
      </span>
      <div className="row-top">
        <span className="row-title">
          {m.starred && <Star className="star-on" />}
          {m.title}
        </span>
        <span className="row-time mono">{timeOf(m.createdAt)}</span>
      </div>
      <div className="row-meta">
        <SourceBadge m={m} />
        {m.duration > 0 && <span>{minutes(m.duration)}</span>}
        <AvatarStack m={m} size={22} />
      </div>
      {m.status === "processing" && stats && stats.total > 0 && importing === undefined && (
        <progress aria-label="Transcribed sections" className="row-progress" max={stats.total} value={stats.done} />
      )}
      {snippet && <p className="row-snippet">{snippet}</p>}
      {m.peaks.length > 0 && !snippet && <Waveform peaks={m.peaks} bars={72} height={20} className="row-wave" />}
      {(status || open > 0 || hl > 0 || m.tags.length > 0) && (
        <div className="row-foot">
          {status && <span className={`status status-${m.status}`}>{status}</span>}
          {open > 0 && (
            <span className="pill pill-task">
              <ListChecks /> {open}
            </span>
          )}
          {hl > 0 && (
            <span className="pill pill-hl">
              <Highlighter /> {hl}
            </span>
          )}
          {m.tags.slice(0, 2).map((t) => (
            <span key={t} className="pill">
              #{t}
            </span>
          ))}
        </div>
      )}
    </button>
  );
}

function excerpt(text: string, q: string) {
  const i = text.toLowerCase().indexOf(q.trim().toLowerCase());
  return text.slice(Math.max(0, i - 50), i + 90).trim();
}
