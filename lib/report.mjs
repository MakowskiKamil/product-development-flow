// `flow report [<period>] [--only <table>[,<table>…]]`: raw rows about projects and
// sessions for a period, as Markdown. It judges nothing (no totals, medians or
// comparisons) and says n/a where its sources hold no value.
// WHY the state dir's git history: every flow write is a commit there with a fixed
// subject, so the commit time is the time of every phase change, set and archive.
// It only reads: no file is written, no state lock taken, no writing git command run.

import fs from "node:fs";
import path from "node:path";
import { fail } from "./fail.mjs";
import { HYGIENE_ID } from "./ids.mjs";
import { PERIODS, localMinute, parsePeriod } from "./period.mjs";
import { git, now, stateDir } from "./state.mjs";

export const USAGE = "flow report [<period>] [--only <table>[,<table>…]]";
const DEFAULT_PERIOD = "7d";
const NOT_AVAILABLE = "n/a";
const RESTORE = "fix the file by hand, or restore it from the state dir's git history";

// --- the history ----------------------------------------------------------------------

// The commit subjects the report reads, one row per form, and the event each one is. The
// writers are lib/spawn.mjs, lib/update.mjs, lib/plan.mjs and keeper/flow-keeper.mjs: a
// subject changed there must be changed here in the same PR.
const SUBJECTS = [
  [/^spawn (\S+): /, ([id]) => ({ type: "spawn", id })],
  // WHY a split at spaces is enough: flow set allows no space in a value.
  [/^set (\S+): (.+)$/, ([id, pairs]) => ({ type: "set", id, fields: Object.fromEntries(pairs.split(" ").map((pair) => [pair.split("=", 1)[0], pair.slice(pair.indexOf("=") + 1)])) })],
  // Not the second entry flow archive can write, which only adds the app session id.
  [/^archive (\S+): (?!app session id$)/, ([id]) => ({ type: "archive", id })],
  [/^keeper: (\S+) archived in the app/, ([id]) => ({ type: "archive", id })],
  [/^keeper: (\S+) cleaned$/, ([id]) => ({ type: "clean", id })],
  [/^phase (\S+): (\S+) → (\S+)$/, ([id, from, to]) => ({ type: "phase", id, from, to })],
];

// lines: `<commit time in epoch seconds> <subject>`, oldest first. Returns the events in
// the same order; id is a session's slug or, for a phase, the project's id. A subject of
// another form (plan, note, refresh, …) is no event.
export function parseHistory(lines) {
  const events = [];
  for (const line of lines) {
    const entry = line.match(/^(\d+) (.*)$/);
    if (!entry) continue;
    for (const [regex, event] of SUBJECTS) {
      const match = entry[2].match(regex);
      if (!match) continue;
      events.push({ time: Number(entry[1]) * 1000, ...event(match.slice(1)) });
      break;
    }
  }
  return events;
}

function readHistory(dir) {
  // WHY this check: without it git would look for a repo in the dirs above, and report
  // the history of whatever it finds there.
  if (!fs.existsSync(path.join(dir, ".git"))) fail(`cannot read the history of state dir ${dir}: it is not a git repo`, `restore ${path.join(dir, ".git")}, or set FLOW_STATE to the right state dir`);
  try {
    // --no-optional-locks: the read must not write in the state dir, not even git's index.
    return parseHistory(git(dir, ["--no-optional-locks", "log", "--reverse", "--no-show-signature", "--format=%ct %s"], { maxBuffer: 256 * 2 ** 20 }).split("\n"));
  } catch (error) {
    return fail(`cannot read the history of state dir ${dir}: ${firstLine(error)}`, `git -C ${dir} log   (shows what git says about it)`);
  }
}

// --- the files --------------------------------------------------------------------------

const firstLine = (error) => String(error.message).trim().split(/[\r\n]/, 1)[0];

// Every <state dir>/<folder>/*/<name>, parsed: [{ file, value }], or { file, error } for
// one that cannot be read. Read without the lock, like the load log's sampler: each file
// is written by temp file + rename, so a read never sees half a file.
function readFiles(dir, folder, name) {
  const parent = path.join(dir, folder);
  let entries;
  try {
    entries = fs.readdirSync(parent).sort();
  } catch (error) {
    if (error.code === "ENOENT") return []; // a new state dir: nothing there yet
    return [{ file: parent, error: firstLine(error) }];
  }
  const files = [];
  for (const entry of entries) {
    const file = path.join(parent, entry, name);
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      // Not such a folder, or one a failed command rolled back since the listing.
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") files.push({ file, error: firstLine(error) });
      continue;
    }
    try {
      files.push({ file, value: JSON.parse(text) });
    } catch {
      files.push({ file, error: "not valid JSON" });
    }
  }
  return files;
}

// WHY a broken record stops the report: a table that is one session short looks complete.
function readRecords(dir) {
  return readFiles(dir, "sessions", "record.json").map(({ file, value, error }) => (error ? fail(`cannot read ${file}: ${error}`, RESTORE) : value));
}

// --- rows ---------------------------------------------------------------------------------

// The first time in times (undefined: not known) and the last one, or now while the thing
// goes on. Without any known time nothing says it was outside a period, so it is in all.
function span(times, ended, now) {
  const known = times.filter((time) => time !== undefined);
  if (!known.length) return { from: -Infinity, to: Infinity };
  return { from: Math.min(...known), to: ended ? Math.max(...known) : now };
}

const touches = ({ from, to }, period) => from <= period.to && to >= period.from;

// Oldest start first, then by id. A start nobody recorded was before the first entry of
// the history, so it comes first.
function byStart(a, b) {
  const [first, second] = [a.started ?? 0, b.started ?? 0];
  return first - second || (a.id < b.id ? -1 : 1);
}

const asTime = (time) => (time === undefined ? undefined : localMinute(time));

// A record's own timestamp as an epoch instant; undefined when it holds none.
const recordTime = (text) => (Number.isNaN(Date.parse(text)) ? undefined : Date.parse(text));

// projects: the project.json files. records: the session records. Returns rows of cells.
export function projectRows({ projects, records, events, period, now }) {
  return projects
    .filter((project) => project.id !== HYGIENE_ID)
    .map((project) => {
      // WHY the first session by its record and not the first spawn entry: a project older
      // than the history can have a later session in it, which did not start the project.
      const [first] = records.filter((record) => record.role === "project" && record.project === project.id).sort((a, b) => (recordTime(a.createdAt) ?? 0) - (recordTime(b.createdAt) ?? 0));
      const started = first && events.find((event) => event.type === "spawn" && event.id === first.slug)?.time;
      const phases = ["spec", "issues", "running", "closed"].map((phase) => events.find((event) => event.type === "phase" && event.id === project.id && event.to === phase)?.time);
      return {
        id: project.id,
        started,
        span: span([started, ...phases], phases.at(-1) !== undefined, now),
        cells: [`${project.id} ${project.name}`, project.initiative, project.playbook, ...[started, ...phases].map(asTime)],
      };
    })
    .filter((row) => touches(row.span, period))
    .sort(byStart)
    .map((row) => row.cells);
}

function pullRequest(record, entry) {
  if (entry) return `#${entry.fields.pr} ${localMinute(entry.time)}`;
  return record.pr ? `#${record.pr} ${NOT_AVAILABLE}` : undefined; // the number without its time
}

export function sessionRows({ records, events, period, now }) {
  const bySlug = Map.groupBy(events, (event) => event.id);
  return records
    .map((record) => {
      const own = bySlug.get(record.slug) ?? [];
      const first = (type, field) => own.find((event) => event.type === type && (!field || Object.hasOwn(event.fields, field)))?.time;
      const started = first("spawn") ?? recordTime(record.createdAt);
      const branch = first("set", "branch");
      const pr = own.findLast((event) => event.type === "set" && Object.hasOwn(event.fields, "pr"));
      const done = own.find((event) => event.type === "set" && event.fields.status === "done")?.time;
      const archived = first("archive");
      const cleaned = first("clean") ?? recordTime(record.cleanedAt);
      const ended = record.status === "archived" || archived !== undefined || cleaned !== undefined;
      return {
        id: record.slug,
        started,
        span: span([started, branch, pr?.time, done, archived, cleaned], ended, now),
        cells: [
          record.slug,
          record.role,
          record.project,
          record.issue,
          [record.model, record.effort].filter(Boolean).join(" "),
          asTime(started),
          asTime(branch),
          pullRequest(record, pr),
          ...[done, archived, cleaned].map(asTime),
        ],
      };
    })
    .filter((row) => touches(row.span, period))
    .sort(byStart)
    .map((row) => row.cells);
}

// --- the tables -----------------------------------------------------------------------------

const TRANSCRIPTS = "the transcripts of the sessions in this period";

// In print order. rows(sources) returns { rows, notes }: rows of cells in the order of
// columns, and the lines that go under Limits. A table without columns has no rows yet.
const TABLES = {
  projects: {
    source: "the state dir's history (phase changes, the start of the first project session) and project files.",
    limits: "a phase time is when `flow phase` ran, not when the work of that phase began or ended; Hygiene has no phases and is not a row; a project that was started before the state dir's first entry has no Started.",
    columns: ["Project", "Initiative", "Playbook", "Started", "Spec", "Issues", "Running", "Closed"],
    rows: (sources) => {
      const files = readFiles(sources.dir, "projects", "project.json");
      return {
        rows: projectRows({ ...sources, projects: files.filter(({ error }) => !error).map(({ value }) => value) }),
        notes: files.filter(({ error }) => error).map(({ file, error }) => `${NOT_AVAILABLE}: ${file}: ${error}`),
      };
    },
  },
  sessions: {
    source: "the state dir's history (`flow spawn`, `flow set`, `flow archive`, the keeper) and session records.",
    limits: "Done is when the project session marked the step done, which can be long after the work ended (the messages table holds the session's own reports); a session that was not started by `flow` is not a row; who worked at the same time is read from the Started and Archived columns, the report computes no overlap.",
    columns: ["Slug", "Role", "Project", "Issue", "Model", "Started", "Branch", "PR", "Done", "Archived", "Cleaned"],
    rows: (sources) => ({ rows: sessionRows(sources), notes: [] }),
  },
  messages: {
    source: `${TRANSCRIPTS} (\`SendMessage\` calls) and session records.`,
    limits: "only the transcript named by the record's session id is read, and one that Claude Code has removed gives no rows; a subagent's own transcript is not read, so its messages are not rows; a message says what the session reported, not what was true.",
  },
  waits: {
    source: `${TRANSCRIPTS} (pushes, questions and the owner's replies), session records and the state dir's history (the phase).`,
    limits: "every push opens a wait, also one that only informs (a release, a link), because the transcript does not say which pushes need an answer; a reply the owner gave elsewhere (another session, Linear, GitHub, a merge) does not close a wait; nights and weekends are inside the hours; an event without an origin is never counted as the owner's.",
  },
  tests: {
    source: `${TRANSCRIPTS} (\`Bash\` calls that start a test runner), session records and the load log (load1).`,
    limits: "a suite started from a script file the session wrote is not seen, because only the command's own text is matched; a runner named inside quotes after a `;` is still a row; a subagent's own transcript is not read, so its test runs are not rows; a background run's end is when the session was told, which can be later than the run's end; `error` covers a failed test, a time-out and an interrupted call alike; without a load log, or outside its samples, the load cells are n/a.",
  },
  prs: {
    source: "GitHub (`gh pr list`) for the repo of every playbook, and session records (the issue).",
    limits: "a pull request that no session record names (a release or housekeeping one) has no issue.",
  },
  ci: {
    source: "GitHub (`gh run list`) for the repo of every playbook.",
    limits: "GitHub lists a re-run once, with the times of its latest attempt; Ended is the run's last change, normally its end; billed minutes are not read.",
  },
};

// --- printing ---------------------------------------------------------------------------------

// A cell on one line that cannot break its table.
function cell(value) {
  const text = String(value ?? "").replaceAll("|", "/").replace(/\r\n|[\r\n]/g, " ").trim();
  return text || NOT_AVAILABLE;
}

const tableRow = (cells) => `| ${cells.join(" | ")} |`;

function section(name, sources) {
  const { source, limits, columns, rows: read } = TABLES[name];
  const { rows, notes } = read ? read(sources) : { rows: [], notes: [] };
  return [
    `## ${name}`,
    "",
    `Source: ${source}`,
    `Limits: ${limits}`,
    ...notes,
    "",
    ...(rows.length ? [tableRow(columns), tableRow(columns.map(() => "--")), ...rows.map((cells) => tableRow(cells.map(cell)))] : ["no rows in this period"]),
  ];
}

// "UTC+01:00": the local offset at an instant.
function offset(time) {
  const minutes = -new Date(time).getTimezoneOffset();
  const [hours, rest] = [Math.floor(Math.abs(minutes) / 60), Math.abs(minutes) % 60].map((part) => String(part).padStart(2, "0"));
  return `UTC${minutes < 0 ? "-" : "+"}${hours}:${rest}`;
}

function heading({ from, to }, time) {
  // Two offsets when the clocks changed inside the period.
  const offsets = [...new Set([offset(from), offset(to)])].join(", then ");
  return [
    `# flow report: ${localMinute(from)} to ${localMinute(to)} local (${offsets})`,
    "",
    `Generated ${localMinute(time)} local. Raw rows only: no totals, medians or comparisons. ${NOT_AVAILABLE} means the sources hold no value.`,
  ];
}

// The names in --only's text; every table without one.
function pickTables(only) {
  const names = Object.keys(TABLES);
  if (only === undefined) return names;
  const picked = only.split(",");
  for (const name of picked) if (!names.includes(name)) fail(`--only ${JSON.stringify(name)} is not a table`, `tables: ${names.join(", ")}`);
  return names.filter((name) => picked.includes(name));
}

// The whole report as one string. text: a period, the last seven days when undefined.
export function report(text = DEFAULT_PERIOD, { only } = {}) {
  const time = Date.parse(now());
  const period = parsePeriod(text, time, `${PERIODS}; usage: ${USAGE}`);
  const names = pickTables(only);
  const dir = stateDir();
  if (!fs.existsSync(dir)) fail(`no state dir at ${dir}`, "flow init, or set FLOW_STATE to the state dir");
  const sources = { dir, events: readHistory(dir), records: readRecords(dir), period, now: time };
  return [heading(period, time), ...names.map((name) => section(name, sources))].map((lines) => lines.join("\n")).join("\n\n");
}
