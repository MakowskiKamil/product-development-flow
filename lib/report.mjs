// `flow report [<period>] [--only <table>[,<table>…]]`: raw rows about projects and
// sessions for a period, as Markdown. It judges nothing (no totals, medians or
// comparisons) and says n/a where its sources hold no value.
// WHY the state dir's git history: every flow write is a commit there with a fixed
// subject, so the commit time is the time of every phase change, set and archive.
// It only reads: no file is written, no state lock taken, no writing git command run. The
// network is used through gh only, for the tables prs and ci.

import fs from "node:fs";
import path from "node:path";
import { fail, firstLine } from "./fail.mjs";
import { HYGIENE_ID } from "./ids.mjs";
import { samplesBetween } from "./load.mjs";
import { DAY_MS, PERIODS, localMinute, parsePeriod, timeOf } from "./period.mjs";
import { listPullRequests, listRuns, pullRequestOf, readRepos } from "./reportGithub.mjs";
import { readTranscripts } from "./reportTranscripts.mjs";
import { git, now, stateDir } from "./state.mjs";

export const USAGE = "flow report [<period>] [--only <table>[,<table>…]]";
const DEFAULT_PERIOD = "7d";
const NOT_AVAILABLE = "n/a";
const SECOND_MS = 1000;
const HOUR_MS = 60 * 60 * SECOND_MS;
// A load sample further away than this says nothing about an instant.
const LOAD_WITHIN_MS = 90 * SECOND_MS;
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

// The project files, and a line for each one that cannot be read.
function readProjects(dir) {
  const files = readFiles(dir, "projects", "project.json");
  return {
    projects: files.filter(({ error }) => !error).map(({ value }) => value),
    notes: files.filter(({ error }) => error).map(({ file, error }) => `${NOT_AVAILABLE}: ${file}: ${error}`),
  };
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

// Oldest start first, then by id; rows equal in both keep their order. A start nobody
// recorded was before the first entry of the history, so it comes first.
function byStart(a, b) {
  const [first, second] = [a.started ?? 0, b.started ?? 0];
  if (first !== second) return first - second;
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

const asTime = (time) => (time === undefined ? undefined : localMinute(time));

// projects: the project.json files. records: the session records. Returns rows of cells.
export function projectRows({ projects, records, events, period, now }) {
  return projects
    .filter((project) => project.id !== HYGIENE_ID)
    .map((project) => {
      // WHY the first session by its record and not the first spawn entry: a project older
      // than the history can have a later session in it, which did not start the project.
      const [first] = records.filter((record) => record.role === "project" && record.project === project.id).sort((a, b) => (timeOf(a.createdAt) ?? 0) - (timeOf(b.createdAt) ?? 0));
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

// The sessions whose span touches the period: { id, started, span, record, cells }.
function sessionsInPeriod({ records, events, period, now }) {
  const bySlug = Map.groupBy(events, (event) => event.id);
  return records
    .map((record) => {
      const own = bySlug.get(record.slug) ?? [];
      const first = (type, field) => own.find((event) => event.type === type && (!field || Object.hasOwn(event.fields, field)))?.time;
      const started = first("spawn") ?? timeOf(record.createdAt);
      const branch = first("set", "branch");
      const pr = own.findLast((event) => event.type === "set" && Object.hasOwn(event.fields, "pr"));
      const done = own.find((event) => event.type === "set" && event.fields.status === "done")?.time;
      const archived = first("archive");
      const cleaned = first("clean") ?? timeOf(record.cleanedAt);
      const ended = record.status === "archived" || archived !== undefined || cleaned !== undefined;
      return {
        id: record.slug,
        record,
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
    .sort(byStart);
}

export function sessionRows(sources) {
  return sessionsInPeriod(sources).map((row) => row.cells);
}

// The things of one kind (messages, waits, tests) that the transcripts hold for the
// period: [{ record, item }], record is the session's. times(item) → its start and end;
// what has no end is not over.
function itemsInPeriod({ sessions, period, now }, kind, times) {
  return sessions
    .flatMap(({ record, [kind]: items }) =>
      items.map((item) => {
        const [started, ended] = times(item);
        return { id: record.slug, started, span: span([started, ended], ended !== undefined, now), record, item };
      }),
    )
    .filter((row) => touches(row.span, period))
    .sort(byStart);
}

// sessions: what readTranscripts returned. records: every record, also of sessions
// outside the period, which can have been written to.
export function messageRows({ sessions, records, period, now }) {
  const slugs = new Map(records.map((record) => [record.name, record.slug]));
  // SendMessage takes a name with or without the session's reference: "<name> [3fa9c1]".
  const slugOf = (to) => slugs.get(to) ?? slugs.get(String(to).replace(/ \[[0-9a-f]+\]$/, "")) ?? "other";
  return itemsInPeriod({ sessions, period, now }, "messages", ({ time }) => [time, time]).map(({ record, item }) => [
    asTime(item.time),
    record.slug,
    record.role,
    record.project,
    record.issue,
    slugOf(item.to),
    item.tag,
  ]);
}

// The phase a project was in at an instant. Before its first phase entry that entry says
// what it came from; a project without any entry still has the phase it was created with.
function phaseAt(time, id, { events, projects }) {
  if (time === undefined) return undefined;
  const moves = events.filter((event) => event.type === "phase" && event.id === id);
  if (!moves.length) return id === HYGIENE_ID ? undefined : projects.find((project) => project.id === id)?.phase;
  return moves.findLast((move) => move.time <= time)?.to ?? moves[0].from;
}

export function waitRows({ sessions, projects, events, period, now }) {
  return itemsInPeriod({ sessions, period, now }, "waits", ({ asked, answered }) => [asked, answered]).map(({ record, item: { asked, via, answered, by, ask } }) => [
    record.slug,
    record.role,
    record.project,
    phaseAt(asked, record.project, { events, projects }),
    asTime(asked),
    via,
    asTime(answered),
    by,
    since(asked, answered, HOUR_MS)?.toFixed(1),
    ask,
  ]);
}

// readSamples(from, to): the load log's samples from the months of these two instants.
export function testRows({ sessions, period, now, readSamples }) {
  const runs = itemsInPeriod({ sessions, period, now }, "tests", ({ started, ended }) => [started, ended]);
  const times = runs.flatMap(({ item }) => [item.started, item.ended]).filter((time) => time !== undefined);
  let samples = [];
  const notes = [];
  try {
    if (times.length) samples = readSamples(Math.min(...times) - LOAD_WITHIN_MS, Math.max(...times) + LOAD_WITHIN_MS);
  } catch (error) {
    notes.push(`${NOT_AVAILABLE}: the load log: ${firstLine(error)}`);
  }
  const rows = runs.map(({ record, item: { kind, started, ended, background, result } }) => [
    record.slug,
    record.role,
    record.issue,
    kind,
    asTime(started),
    asTime(ended),
    since(started, ended, SECOND_MS)?.toFixed(0),
    background,
    result,
    loadAt(started, samples),
    loadAt(ended, samples),
  ]);
  return { rows, notes };
}

// From one instant to a later one, in units; undefined when one of them is not known.
const since = (from, to, unit) => (from === undefined || to === undefined ? undefined : (to - from) / unit);

// load1 of the sample nearest to an instant, undefined without one close enough.
function loadAt(time, samples) {
  if (time === undefined) return undefined;
  let nearest;
  let distance = LOAD_WITHIN_MS;
  for (const sample of samples) {
    const away = Math.abs(sample.time - time);
    if (away > distance || (nearest && away === distance)) continue;
    nearest = sample;
    distance = away;
  }
  return nearest?.load1?.toFixed(2);
}

// Things with a start, in the period and in order: { id, started, span, cells } → cells.
const cellsInPeriod = (rows, period) =>
  rows
    .filter((row) => touches(row.span, period))
    .sort(byStart)
    .map((row) => row.cells);

// The issues of the sessions whose record names a pull request, once each.
// WHY the time: a playbook can move to another repo, where the numbers start again. A
// number recorded before this pull request was opened belongs to one of the old repo, and
// one without an entry in the history does not say when.
function issuesOf(pr, { records, events }) {
  const recorded = (slug) => events.findLast((event) => event.type === "set" && event.id === slug && Object.hasOwn(event.fields, "pr"))?.time;
  const naming = records.filter((record) => record.playbook === pr.playbook && record.pr === pr.number && record.issue && recorded(record.slug) >= pr.opened);
  return [...new Set(naming.map((record) => record.issue))];
}

// pullRequests: what listPullRequests returned.
export function pullRequestRows({ pullRequests, records, events, period, now }) {
  const rows = pullRequests.map((pr) => {
    const over = pr.merged ?? pr.closed;
    return {
      id: pr.number,
      started: pr.opened,
      span: span([pr.opened, over], over !== undefined, now),
      cells: [
        pr.playbook,
        `#${pr.number}`,
        issuesOf(pr, { records, events }).join(", "),
        pr.branch,
        pr.state,
        asTime(pr.opened),
        asTime(pr.merged),
        pr.merged === undefined ? asTime(pr.closed) : undefined,
      ],
    };
  });
  return cellsInPeriod(rows, period);
}

// runs: what listRuns returned.
export function runRows({ runs, pullRequests, period, now }) {
  const rows = runs.map((run) => {
    const pr = pullRequestOf(run, pullRequests);
    return {
      id: run.id,
      started: run.created,
      span: span([run.created, run.started, run.ended], run.ended !== undefined, now),
      cells: [
        run.playbook,
        run.id,
        run.workflow,
        run.event,
        run.branch,
        pr && `#${pr.number}`,
        run.sha?.slice(0, 7),
        run.attempt,
        ...[run.created, run.started, run.ended].map(asTime),
        since(run.started, run.ended, SECOND_MS)?.toFixed(0),
        run.conclusion,
      ],
    };
  });
  return cellsInPeriod(rows, period);
}

// --- the tables -----------------------------------------------------------------------------

const TRANSCRIPTS = "the transcripts of the sessions in this period";

// In print order. rows(sources) returns { rows, notes }: rows of cells in the order of
// columns, and the lines that go under Limits.
const TABLES = {
  projects: {
    source: "the state dir's history (phase changes, the start of the first project session) and project files.",
    limits: "a phase time is when `flow phase` ran, not when the work of that phase began or ended; Hygiene has no phases and is not a row; a project that was started before the state dir's first entry has no Started.",
    columns: ["Project", "Initiative", "Playbook", "Started", "Spec", "Issues", "Running", "Closed"],
    rows: (sources) => {
      const { projects, notes } = readProjects(sources.dir);
      return { rows: projectRows({ ...sources, projects }), notes };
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
    limits: "only the transcript named by the record's session id is read, and one that Claude Code has removed gives no rows (the sessions without a transcript are listed by slug under this line); a subagent's own transcript is not read, so its messages are not rows; a call that only asks to be told when a session is idle is a row too, without a tag; To is `other` when no record has the receiver's name, which includes a reply sent to an address instead of a name; a message says what the session reported, not what was true.",
    columns: ["Time", "Slug", "Role", "Project", "Issue", "To", "Tag"],
    rows: (sources) => {
      const { sessions, notes } = sources.transcripts();
      return { rows: messageRows({ ...sources, sessions }), notes };
    },
  },
  waits: {
    source: `${TRANSCRIPTS} (pushes, questions and the owner's replies), session records, the state dir's history and project files (the phase).`,
    limits: "every push opens a wait, also one that only informs (a release, a link), because the transcript does not say which pushes need an answer; a reply the owner gave elsewhere (another session, Linear, GitHub, a merge) does not close a wait; nights and weekends are inside the hours; an event without an origin is never counted as the owner's.",
    columns: ["Slug", "Role", "Project", "Phase", "Asked", "Via", "Answered", "By", "Hours", "Ask"],
    rows: (sources) => {
      const { sessions, notes } = sources.transcripts();
      const { projects, notes: unread } = readProjects(sources.dir);
      return { rows: waitRows({ ...sources, sessions, projects }), notes: [...notes, ...unread] };
    },
  },
  tests: {
    source: `${TRANSCRIPTS} (\`Bash\` calls that start a test runner), session records and the load log (load1).`,
    limits: "a suite started from a script file the session wrote, or from the lines of a heredoc, is not seen, because only the command's own text is matched; a runner behind another word (`timeout 60 …`, `npx --yes …`, `do …`) is not seen either; a runner named inside quotes after a `;`, a `|` or a line break is still a row; a subagent's own transcript is not read, so its test runs are not rows; a background run's end is when the session was told, which can be later than the run's end; `moved` is a foreground run that Claude Code moved to the background (past its time-out, or to deliver a message), and it ends like a background one; `error` covers a failed test, a time-out and an interrupted call alike; `ok` is about the whole command, so a failed run whose output went through another command (`| tail`) can be `ok`; without a load log, or outside its samples, the load cells are n/a.",
    columns: ["Slug", "Role", "Issue", "Kind", "Started", "Ended", "Seconds", "Background", "Result", "load1 start", "load1 end"],
    rows: (sources) => {
      const { sessions, notes } = sources.transcripts();
      const runs = testRows({ ...sources, sessions, readSamples: samplesBetween });
      return { rows: runs.rows, notes: [...notes, ...runs.notes] };
    },
  },
  prs: {
    source: "GitHub (`gh pr list`) for the repo of every playbook, session records (the issue) and the state dir's history (when a record got its PR).",
    limits: "a pull request that no session record names (a release or housekeeping one) has no issue; a record holds the session's last pull request only, so an earlier one of the same session has none either; a number recorded before the pull request was opened belongs to another repo and gives no issue, and so does one the history has no `flow set` entry for.",
    columns: ["Playbook", "PR", "Issue", "Head branch", "State", "Opened", "Merged", "Closed"],
    rows: (sources) => {
      const { pullRequests, notes } = sources.pullRequests();
      return { rows: pullRequestRows({ ...sources, pullRequests }), notes: [...sources.repos().notes, ...notes] };
    },
  },
  ci: {
    source: "GitHub (`gh run list`, and `gh pr list` for the PR) for the repo of every playbook.",
    limits: "GitHub lists a re-run once, with the times of its latest attempt; a run created more than a day before the period is not listed, also when it ran or was run again inside it; PR is the one pull request with the run's head branch that was open when the run was created, n/a when several were; Ended is the run's last change, normally its end; billed minutes are not read.",
    columns: ["Playbook", "Run", "Workflow", "Event", "Head branch", "PR", "Sha", "Attempt", "Created", "Started", "Ended", "Seconds", "Conclusion"],
    rows: (sources) => {
      const { repos, notes } = sources.repos();
      const { runs, notes: unlisted } = listRuns(repos, sources.period);
      const { pullRequests, notes: unmatched } = sources.pullRequests();
      return { rows: runRows({ ...sources, runs, pullRequests }), notes: [...notes, ...unlisted, ...unmatched] };
    },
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
  const { rows, notes } = read(sources);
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

// Every offset that occurs in a period, more than one when the clocks changed inside it.
// WHY day by day: a period that holds a whole summer has the same offset at both ends.
function offsets({ from, to }) {
  const found = new Set();
  for (let time = from; time < to; time += DAY_MS) found.add(offset(time));
  return [...found.add(offset(to))].join(" and ");
}

function heading(period, time) {
  return [
    `# flow report: ${localMinute(period.from)} to ${localMinute(period.to)} local (${offsets(period)})`,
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

// read(), called by the first table that asks and kept for the others.
function once(read) {
  let value;
  return () => (value ??= read());
}

// The whole report as one string. text: a period, the last seven days when undefined.
export function report(text = DEFAULT_PERIOD, { only } = {}) {
  const time = Date.parse(now());
  const period = parsePeriod(text, time, `${PERIODS}; usage: ${USAGE}`);
  const names = pickTables(only);
  const dir = stateDir();
  if (!fs.existsSync(dir)) fail(`no state dir at ${dir}`, "flow init, or set FLOW_STATE to the state dir");
  const sources = { dir, events: readHistory(dir), records: readRecords(dir), period, now: time };
  // WHY only when a table asks: a report without the transcript tables must not read
  // hundreds of MB, and one without prs and ci must not wait for GitHub.
  sources.transcripts = once(() => readTranscripts(sessionsInPeriod(sources).map(({ record }) => record)));
  sources.repos = once(readRepos);
  sources.pullRequests = once(() => listPullRequests(sources.repos().repos));
  return [heading(period, time), ...names.map((name) => section(name, sources))].map((lines) => lines.join("\n")).join("\n\n");
}
