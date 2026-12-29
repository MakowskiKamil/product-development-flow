// `flow report` (lib/report.mjs): the history parser and the row functions on fixture
// events, and the command through the CLI on a temp state dir whose history is made with
// `git commit` under pinned dates. Ids and names are invented.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { parseHistory, projectRows, sessionRows } from "../lib/report.mjs";
import { githubRepo, pullRequestOf } from "../lib/reportGithub.mjs";
import { readLines, testKind } from "../lib/reportTranscripts.mjs";
import { assertRefusal, gitIn, ROOT, setup } from "./helpers.mjs";

const TABLES = ["projects", "sessions", "messages", "waits", "tests", "prs", "ci"];
const NOW = "2026-12-29T08:10:00Z"; // 09:10 in Berlin
const WEEK = "2026-12-22..2026-12-28";
const PERIODS = "periods: today \\| yesterday \\| <n>d \\| YYYY-MM-DD \\| YYYY-MM \\| YYYY-MM-DD\\.\\.YYYY-MM-DD";
const USAGE = "usage: flow report \\[<period>\\] \\[--only <table>\\[,<table>…\\]\\]";

// setup() plus a state dir, an origin on GitHub for the test playbook's repo, and the fake
// gh. ctx.history commits subjects under pinned dates, ctx.report runs the command and
// returns its lines.
function world(t) {
  const ctx = setup(t);
  ctx.init();
  Object.assign(ctx.env, { FLOW_NOW: NOW, TZ: "Europe/Berlin", FLOW_GH: path.join(ROOT, "test", "fixtures", "fake-gh.mjs") });
  gitIn(ctx.repo, ["remote", "add", "origin", "git@github.com:acme/app.git"]);
  // The detached maintenance git starts after a commit would change files in .git while
  // a test compares them.
  for (const key of ["gc.auto=0", "maintenance.auto=false"]) gitIn(ctx.state, ["config", ...key.split("=")]);
  ctx.history = (entries) => {
    for (const [time, subject] of entries) {
      const env = { ...process.env, GIT_AUTHOR_DATE: time, GIT_COMMITTER_DATE: time };
      execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-q", "--allow-empty", "-m", subject], { cwd: ctx.state, env });
    }
  };
  ctx.report = (...args) => {
    const result = ctx.run(["report", ...args]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    return result.stdout.trimEnd().split("\n");
  };
  // Writes a session's transcript: one line per event, a string as it is.
  ctx.transcript = (sessionId, events) => {
    const dir = path.join(ctx.claudeHome, "projects", "-app");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), events.map((event) => `${typeof event === "string" ? event : JSON.stringify(event)}\n`).join(""));
  };
  // What the fake gh answers (test/fixtures/fake-gh.mjs).
  ctx.github = (answers) => {
    ctx.env.FAKE_GH_ANSWERS = path.join(ctx.root, "gh-answers.json");
    fs.writeFileSync(ctx.env.FAKE_GH_ANSWERS, JSON.stringify(answers));
  };
  // Runs a report and returns the arguments of its gh calls, one string per call.
  ctx.ghCalls = (...args) => {
    ctx.env.FAKE_GH_LOG = path.join(ctx.root, "gh.log");
    fs.rmSync(ctx.env.FAKE_GH_LOG, { force: true });
    ctx.report(...args);
    if (!fs.existsSync(ctx.env.FAKE_GH_LOG)) return [];
    return fs.readFileSync(ctx.env.FAKE_GH_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line).join(" "));
  };
  // Another playbook, with a repo of its own and that repo's origin.
  ctx.playbook = (name, origin, more = {}) => {
    const repo = path.join(ctx.root, `repo-${name}`);
    fs.mkdirSync(repo);
    gitIn(repo, ["init", "-q"]);
    if (origin) gitIn(repo, ["remote", "add", "origin", origin]);
    const config = JSON.parse(fs.readFileSync(path.join(ctx.playbooks, "test", "config.json"), "utf8"));
    fs.mkdirSync(path.join(ctx.playbooks, name));
    fs.writeFileSync(path.join(ctx.playbooks, name, "config.json"), JSON.stringify({ ...config, repo, ...more }));
  };
  return ctx;
}

// Events of a transcript, written by hand in Claude Code's format. time: "HH:MM[:SS]" UTC
// on 2026-12-23, or a whole instant.
const instant = (time) => (time.includes("T") ? time : `2026-12-23T${time.length === 5 ? `${time}:00` : time}.000Z`);
const call = (time, name, input, id = "toolu_0") => ({ type: "assistant", timestamp: instant(time), message: { role: "assistant", content: [{ type: "text", text: "…" }, { type: "tool_use", id, name, input }] } });
const result = (time, id, { error, ...toolUseResult } = {}) => ({ type: "user", timestamp: instant(time), toolUseResult, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: error, content: "output" }] } });
const typed = (time, kind, text = "a text") => ({ type: "user", timestamp: instant(time), ...(kind ? { origin: { kind } } : {}), message: { role: "user", content: text } });
// The same, arrived while the session was busy.
const queued = (time, kind, text = "a text") => ({ type: "attachment", timestamp: instant(time), attachment: { type: "queued_command", prompt: text, origin: { kind } } });
const notice = (id, summary) => `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n<summary>${summary}</summary>\n</task-notification>`;

const project = (id, name, more = {}) => ({ [`projects/${id}/project.json`]: { id, name, initiative: "I-1", phase: "running", playbook: "test", slug: id.toLowerCase(), ...more } });
const record = (slug, more = {}) => ({ slug, role: "build", project: "P-APP-1", issue: "APP-1", model: "opus", effort: "high", pr: null, status: "running", createdAt: "2026-12-20T07:59:00Z", cleanedAt: null, ...more });
const records = (...list) => Object.fromEntries(list.map((item) => [`sessions/${item.slug}/record.json`, item]));

// Rows as gh prints them, open and finished unless more says otherwise.
const pr = (number, headRefName, more = {}) => ({ number, headRefName, state: "OPEN", createdAt: "2026-12-23T08:00:00Z", mergedAt: null, closedAt: null, isCrossRepository: false, ...more });
const run = (databaseId, headBranch, more = {}) => ({
  databaseId,
  headBranch,
  workflowName: "test",
  event: "pull_request",
  headSha: "0123456789abcdef0123456789abcdef01234567",
  attempt: 1,
  status: "completed",
  conclusion: "success",
  createdAt: "2026-12-23T09:00:00Z",
  startedAt: "2026-12-23T09:00:05Z",
  updatedAt: "2026-12-23T09:01:40Z",
  ...more,
});

const headings = (lines) => lines.filter((line) => line.startsWith("## ")).map((line) => line.slice(3));
// The lines of one table's section, its heading left out.
function sectionOf(lines, name) {
  const from = lines.indexOf(`## ${name}`) + 1;
  const next = lines.findIndex((line, index) => index >= from && line.startsWith("## "));
  return lines.slice(from, next === -1 ? undefined : next);
}
// The rows of a section as arrays of cells, without the header and the separator.
const rowsOf = (lines, name) =>
  sectionOf(lines, name)
    .filter((line) => line.startsWith("| "))
    .slice(2)
    .map((line) => line.slice(2, -2).split(" | "));

// Every file under a dir with the hash of its bytes.
function contents(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
    .map((file) => `${file} ${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`);
}

// --- the frame -------------------------------------------------------------------------

// protects: AC1: the first line names the period and the local offset, the line under it when the report was made; the seven tables follow in the spec's order, each with one Source and one Limits line and, without rows, "no rows in this period"
// fails_when: a table is missing or out of order, a table without rows drops its Source or Limits line, or times are printed in UTC
// no_claim: the wording of the Source and Limits lines
test("flow report prints its heading and the seven tables, also without rows", (t) => {
  const ctx = world(t);
  const lines = ctx.report(WEEK);
  assert.equal(lines[0], "# flow report: 2026-12-22 00:00 to 2026-12-28 23:59 local (UTC+01:00)");
  assert.equal(lines[1], "");
  assert.equal(lines[2], "Generated 2026-12-29 09:10 local. Raw rows only: no totals, medians or comparisons. n/a means the sources hold no value.");
  assert.deepEqual(headings(lines), TABLES);
  for (const name of TABLES) {
    const [blank, source, limits, blank2, rows] = sectionOf(lines, name);
    assert.match(source, /^Source: \S/, name);
    assert.match(limits, /^Limits: \S/, name);
    assert.deepEqual([blank, blank2, rows], ["", "", "no rows in this period"], name);
  }
});

// protects: AC1: --only prints the named tables only, in the report's order; an unknown name is refused with the list of names; a bad period is refused with the periods and the usage; an extra argument is refused
// fails_when: --only is ignored or keeps the typed order, or a refusal exits 0, prints a report, or names flow load's commands
// no_claim: --only given twice (the last one counts)
test("flow report takes --only and refuses unknown tables and periods", (t) => {
  const ctx = world(t);
  assert.deepEqual(headings(ctx.report(WEEK, "--only", "waits,ci")), ["waits", "ci"]);
  assert.deepEqual(headings(ctx.report("--only", "ci,waits")), ["waits", "ci"]);
  const refused = (args, expected) => {
    const result = ctx.run(["report", ...args]);
    assertRefusal(result, expected);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trimEnd().split("\n").length, 2);
  };
  const names = new RegExp(`^fix: tables: ${TABLES.join(", ")}$`);
  refused(["--only", "wait"], { first: /^flow report: --only "wait" is not a table$/, fix: names });
  refused(["--only", "waits,"], { first: /^flow report: --only "" is not a table$/, fix: names });
  refused(["--only", "constructor"], { first: /^flow report: --only "constructor" is not a table$/, fix: names });
  for (const word of ["2026-13", "0d", "sample", ""]) {
    refused([word], { first: new RegExp(`^flow report: "${word}" is neither a period`), fix: new RegExp(`^fix: ${PERIODS}; ${USAGE}$`) });
  }
  refused(["7d", "today"], { first: /^flow report: unexpected argument "today"$/, fix: new RegExp(`^fix: ${USAGE}$`) });
});

// protects: AC1: without a period the report covers the seven days that end now; the first line names every offset that occurs inside the period, also when it ends in the offset it began with
// fails_when: no argument means today, or a period across one or two clock changes claims one offset for all its times
// no_claim: which of the times below is in which offset
test("flow report without a period covers the last seven days", (t) => {
  const ctx = world(t);
  assert.equal(ctx.report()[0], "# flow report: 2026-12-22 09:10 to 2026-12-29 09:10 local (UTC+01:00)");
  assert.equal(ctx.report("2026-10-24..2026-10-26")[0], "# flow report: 2026-10-24 00:00 to 2026-10-26 23:59 local (UTC+02:00 and UTC+01:00)");
  assert.equal(ctx.report("2026-01-10..2026-12-20", "--only", "ci")[0], "# flow report: 2026-01-10 00:00 to 2026-12-20 23:59 local (UTC+01:00 and UTC+02:00)");
  const west = ctx.run(["report", "today"], { TZ: "America/St_Johns" });
  assert.match(west.stdout, /^# flow report: 2026-12-29 00:00 to 2026-12-29 23:59 local \(UTC-03:30\)\n/);
});

// --- the history --------------------------------------------------------------------------

// protects: AC2: every commit subject flow and the keeper write is either the documented event with its time, or no event; one set entry can set several fields
// fails_when: a subject of the list is read as another event, `archive …: app session id` counts as an archive, or a plan, note, refresh or other keeper entry becomes an event
// no_claim: that the writers still write these subjects: a changed writer must change this fixture in the same PR
test("parseHistory reads the events of the state dir's commit subjects", () => {
  const subjects = [
    "flow init --playbook test",
    "spawn app-1-build: P-APP-1·APP-1 Search: archive p-app-1: found",
    "set app-1-build: branch=dev/app-1-search pr=12",
    "set app-1-build: status=done",
    "plan P-APP-1: 2 issue(s), release: owner → self",
    "note P-APP-1: 2026-12-20 phase P-APP-1: spec → issues",
    "refresh P-APP-1: 3 card(s) changed",
    "phase P-APP-1: issues → running",
    "archiver: Archiver",
    "recover: uncommitted changes",
    "archive app-1-build: P-APP-1·APP-1 Search",
    "archive app-1-build: app session id",
    "keeper: app-2-qa archived in the app (4090)",
    "keeper: app-1-build cleaned",
    "keeper: app-1-build cleanup blocked",
    "keeper: app-1-build cleanup unblocked",
    "keeper: app-1-build claude rm timed out",
    "keeper: app-1-build claude rm failed",
    "keeper: app-1-build branches",
    "keeper: app-1-build fetch failed",
    "keeper: orphan alert for p-app-1",
  ];
  const events = parseHistory([...subjects.map((subject, index) => `${1000 + index} ${subject}`), ""]);
  assert.deepEqual(events, [
    { time: 1_001_000, type: "spawn", id: "app-1-build" },
    { time: 1_002_000, type: "set", id: "app-1-build", fields: { branch: "dev/app-1-search", pr: "12" } },
    { time: 1_003_000, type: "set", id: "app-1-build", fields: { status: "done" } },
    { time: 1_007_000, type: "phase", id: "P-APP-1", from: "issues", to: "running" },
    { time: 1_010_000, type: "archive", id: "app-1-build" },
    { time: 1_012_000, type: "archive", id: "app-2-qa" },
    { time: 1_013_000, type: "clean", id: "app-1-build" },
  ]);
});

// --- projects and sessions --------------------------------------------------------------------

// protects: AC3: each projects column holds the time of its history entry, oldest start first; a project without a closed entry prints n/a and is a row of every later period; a closed one is not; hygiene is no row; Started is the first project session's spawn, not a later one's, and n/a when the history holds none
// fails_when: a column takes another entry's time, an open project drops out of a later period, a closed one stays in, or a second project session gives a project its Started
// no_claim: that the work of a phase began when flow phase ran
test("flow report prints one row per project with the times of its phases", (t) => {
  const ctx = world(t);
  ctx.seed({
    ...project("P-APP-1", "Search"),
    ...project("P-APP-2", "Export | import", { initiative: null }),
    ...project("P-APP-3", "Old"),
    ...project("P-APP-4", "Older than the history"),
    ...project("H", "Hygiene", { initiative: null }),
    ...records(
      record("p-app-1", { role: "project", issue: null }),
      record("p-app-1-2", { role: "project", issue: null, createdAt: "2026-12-24T08:00:00Z" }),
      record("p-app-2", { role: "project", project: "P-APP-2", issue: null }),
      record("p-app-3", { role: "project", project: "P-APP-3", issue: null }),
      record("p-app-4", { role: "project", project: "P-APP-4", issue: null, createdAt: "2026-10-01T08:00:00Z" }),
      record("p-app-4-2", { role: "project", project: "P-APP-4", issue: null, createdAt: "2026-12-24T08:00:00Z" }),
    ),
  });
  ctx.history([
    ["2026-12-10T08:00:00Z", "spawn p-app-3: (P) I-1·Old P-APP-3"],
    ["2026-12-21T22:59:59Z", "phase P-APP-3: running → closed"], // the last second before the week
    ["2026-12-22T08:00:00Z", "spawn p-app-2: (P) Export P-APP-2"],
    ["2026-12-20T08:00:00Z", "spawn p-app-1: (P) I-1·Search P-APP-1"],
    ["2026-12-20T09:00:00Z", "phase P-APP-1: intake → spec"],
    ["2026-12-21T10:00:00Z", "phase P-APP-1: spec → issues"],
    ["2026-12-21T11:30:00Z", "phase P-APP-1: issues → running"],
    ["2026-12-24T08:00:01Z", "spawn p-app-1-2: (P) I-1·Search P-APP-1 2"],
    ["2026-12-24T08:00:02Z", "spawn p-app-4-2: (P) I-1·Older than the history P-APP-4 2"],
    ["2026-12-24T09:00:00Z", "phase P-APP-4: issues → running"],
    ["2026-12-27T12:00:00Z", "phase P-APP-1: running → closed"],
  ]);
  const lines = ctx.report(WEEK, "--only", "projects");
  assert.ok(lines.includes("| Project | Initiative | Playbook | Started | Spec | Issues | Running | Closed |"), lines.join("\n"));
  const older = ["P-APP-4 Older than the history", "I-1", "test", "n/a", "n/a", "n/a", "2026-12-24 10:00", "n/a"];
  const open = ["P-APP-2 Export / import", "n/a", "test", "2026-12-22 09:00", "n/a", "n/a", "n/a", "n/a"];
  assert.deepEqual(rowsOf(lines, "projects"), [
    older,
    ["P-APP-1 Search", "I-1", "test", "2026-12-20 09:00", "2026-12-20 10:00", "2026-12-21 11:00", "2026-12-21 12:30", "2026-12-27 13:00"],
    open,
  ]);
  assert.deepEqual(rowsOf(ctx.report("today", "--only", "projects"), "projects"), [older, open]);
  assert.deepEqual(rowsOf(ctx.report("2026-12-21", "--only", "projects"), "projects").map(([name]) => name), ["P-APP-3 Old", "P-APP-1 Search"]);
});

// protects: AC3: each sessions column holds its history entry's time: the first branch, the last PR with its number, done, the first archive (flow's or the keeper's), cleaned; without an entry Started and Cleaned fall back to the record; every role is a row; a session that ended before the period is not
// fails_when: a later archive or branch entry moves a time, the first PR is shown, a keeper archive prints n/a, or an ended session stays in every later period
// no_claim: that the session worked between these times
test("flow report prints one row per session with the times of its entries", (t) => {
  const ctx = world(t);
  ctx.seed(
    records(
      record("app-1-build", { status: "archived", pr: 14, cleanedAt: "2026-12-23T23:00:00Z" }),
      record("app-2-qa", { role: "qa", issue: "APP-2", status: "archived", createdAt: "2026-12-22T10:00:00Z", cleanedAt: "2026-12-24T11:00:00Z" }),
      record("app-3-build", { issue: "APP-3", status: "archived" }),
      record("i-1", { role: "initiative", project: null, issue: null, effort: undefined, createdAt: "2026-11-01T08:00:00Z" }),
      record("hygiene", { role: "hygiene", project: "H", issue: null, pr: 9, createdAt: "2026-11-02T08:00:00Z" }),
    ),
  );
  ctx.history([
    ["2026-12-20T08:00:00Z", "spawn app-1-build: P-APP-1·APP-1 Search"],
    ["2026-12-20T08:01:00Z", "spawn app-3-build: P-APP-1·APP-3 Filters"],
    ["2026-12-20T08:05:00Z", "set app-1-build: branch=dev/app-1-search"],
    ["2026-12-20T10:00:00Z", "set app-1-build: pr=12"],
    ["2026-12-21T09:00:00Z", "keeper: app-3-build archived in the app (4090)"],
    ["2026-12-21T09:05:00Z", "keeper: app-3-build cleaned"],
    ["2026-12-21T10:00:00Z", "set app-1-build: branch=dev/app-1-follow-up pr=14"],
    ["2026-12-22T10:00:00Z", "set app-1-build: status=done"],
    ["2026-12-22T11:00:00Z", "archive app-1-build: P-APP-1·APP-1 Search"],
    ["2026-12-22T12:00:00Z", "archive app-1-build: app session id"],
    ["2026-12-22T13:00:00Z", "keeper: app-1-build cleaned"],
    ["2026-12-24T10:00:00Z", "keeper: app-2-qa archived in the app (4090)"],
  ]);
  const lines = ctx.report(WEEK, "--only", "sessions");
  assert.ok(lines.includes("| Slug | Role | Project | Issue | Model | Started | Branch | PR | Done | Archived | Cleaned |"), lines.join("\n"));
  const running = [
    ["i-1", "initiative", "n/a", "n/a", "opus", "2026-11-01 09:00", "n/a", "n/a", "n/a", "n/a", "n/a"],
    ["hygiene", "hygiene", "H", "n/a", "opus high", "2026-11-02 09:00", "n/a", "#9 n/a", "n/a", "n/a", "n/a"],
  ];
  assert.deepEqual(rowsOf(lines, "sessions"), [
    ...running,
    ["app-1-build", "build", "P-APP-1", "APP-1", "opus high", "2026-12-20 09:00", "2026-12-20 09:05", "#14 2026-12-21 11:00", "2026-12-22 11:00", "2026-12-22 12:00", "2026-12-22 14:00"],
    ["app-2-qa", "qa", "P-APP-1", "APP-2", "opus high", "2026-12-22 11:00", "n/a", "n/a", "n/a", "2026-12-24 11:00", "2026-12-24 12:00"],
  ]);
  assert.deepEqual(rowsOf(ctx.report("today", "--only", "sessions"), "sessions"), running);
});

// protects: rule 2: a row is in the period when its span touches it, both ends included; equal starts are ordered by id; what has no known time at all is a row of every period
// fails_when: a session that ends in the period's first second or starts in its last one is dropped, one a second outside is kept, or an unknown time hides a row
// no_claim: a clock that ran backwards between two entries
test("a row is in the period when its span touches it", () => {
  const period = { from: 100_000, to: 200_999 };
  const session = (slug, start, end) => ({ record: { slug, status: end ? "archived" : "running" }, events: [{ type: "spawn", id: slug, time: start }, ...(end ? [{ type: "archive", id: slug, time: end }] : [])] });
  const slugs = (now, ...sessions) => sessionRows({ records: sessions.map((one) => one.record), events: sessions.flatMap((one) => one.events), period, now }).map(([slug]) => slug);
  assert.deepEqual(slugs(900_000, session("ends-before", 1000, 99_000), session("ends-first", 1000, 100_000), session("spans", 1000, 900_000), session("starts-last", 200_000), session("starts-after", 201_000)), ["ends-first", "spans", "starts-last"]);
  assert.deepEqual(slugs(99_000, session("open", 1000)), [], "a period that has not begun");
  assert.deepEqual(slugs(900_000, session("b", 5000), session("a", 5000)), ["a", "b"]);
  const silent = { records: [], events: [], projects: [{ id: "P-APP-9", name: "Silent" }], period, now: 900_000 };
  assert.deepEqual(projectRows(silent), [["P-APP-9 Silent", undefined, undefined, undefined, undefined, undefined, undefined, undefined]]);
});

// protects: rule 2: a cell stays on its line and in its column: "|" becomes "/" and a line break a space
// fails_when: a name that holds one of them breaks the Markdown table
// no_claim: other Markdown in a name (backticks, asterisks)
test("a cell cannot break its table", (t) => {
  const ctx = world(t);
  ctx.seed(project("P-APP-1", "a|b\r\nc\nd"));
  assert.equal(rowsOf(ctx.report("--only", "projects"), "projects")[0][0], "P-APP-1 a/b c d");
});

// --- what the transcripts hold ---------------------------------------------------------------------

// protects: AC4: one row per SendMessage call in the period, oldest first across sessions, with the leading [WORD] as its tag, n/a without one; To is the slug of the record with that name, with or without the session's reference, else other; no other text of a message is printed; a session without a transcript is listed by slug under Limits
// fails_when: a message's text or an unknown receiver's name reaches the output, a word inside the text counts as the tag, a message outside the period is a row, or a missing transcript is silent
// no_claim: that the message arrived, or that Claude Code keeps this event format
test("flow report prints one row per message with its tag and no other text", (t) => {
  const ctx = world(t);
  ctx.seed(
    records(
      record("app-1-build", { name: "I-1·P-APP-1·APP-1 Search", sessionId: "s-build" }),
      record("p-app-1", { name: "(P) I-1·Search P-APP-1", role: "project", issue: null, sessionId: "s-project" }),
      record("app-2-qa", { name: "I-1·P-APP-1·APP-2 Filters", role: "qa", issue: "APP-2", sessionId: "s-gone" }),
    ),
  );
  const parent = "(P) I-1·Search P-APP-1";
  ctx.transcript("s-build", [
    call("2026-12-21T22:59:59.999Z", "SendMessage", { to: parent, message: "[DONE] the day before the period" }),
    call("08:00", "SendMessage", { to: parent, summary: "SECRET-summary", message: "[BLOCKED] SECRET-text: [DONE] is not the tag" }),
    call("08:20", "SendMessage", { to: `${parent} [3fa9c1]`, message: "SECRET-text [ASK] in the middle" }),
    call("08:30", "SendMessage", { to: "SECRET-helper", message: "[not a tag] SECRET-text" }),
    call("08:40", "SendMessage", { to: parent, notify_when_idle: true }),
    call("08:50", "Read", { message: "[DONE]" }),
  ]);
  ctx.transcript("s-project", [call("08:10", "SendMessage", { to: "I-1·P-APP-1·APP-1 Search", message: "\n[FYI] SECRET-text" })]);
  const lines = ctx.report(WEEK, "--only", "messages");
  assert.ok(lines.includes("| Time | Slug | Role | Project | Issue | To | Tag |"), lines.join("\n"));
  const build = ["app-1-build", "build", "P-APP-1", "APP-1"];
  assert.deepEqual(rowsOf(lines, "messages"), [
    ["2026-12-23 09:00", ...build, "p-app-1", "[BLOCKED]"],
    ["2026-12-23 09:10", "p-app-1", "project", "P-APP-1", "n/a", "app-1-build", "[FYI]"],
    ["2026-12-23 09:20", ...build, "p-app-1", "n/a"],
    ["2026-12-23 09:30", ...build, "other", "n/a"],
    ["2026-12-23 09:40", ...build, "p-app-1", "n/a"],
  ]);
  assert.equal(sectionOf(lines, "messages")[3], "Sessions without a transcript: app-2-qa");
  assert.doesNotMatch(lines.join("\n"), /SECRET/);
});

// protects: AC5 and the project rulings: a push or a question opens a wait when none is open; a typed message closes it (a user event or one queued while the session was busy), and so does the answer to a question asked since it opened; Phase is the project's at Asked from the history, before its first phase entry what that entry came from, without any entry the project file's; Ask is the first 100 characters, the only text printed
// fails_when: a second push opens a wait, a message of another session, a task notification, an event without an origin, a failed question or the answer to an earlier question closes one, an open wait gets a time, or the owner's reply is printed
// no_claim: that a push needed an answer, or that the owner did not answer elsewhere
test("flow report prints one row per wait on the owner", (t) => {
  const ctx = world(t);
  const coordinator = { role: "project", issue: null };
  ctx.seed({
    ...project("P-APP-1", "Search", { phase: "issues" }),
    ...project("P-APP-2", "Export", { phase: "intake" }),
    ...records(
      record("p-app-1", { ...coordinator, sessionId: "s-1" }),
      record("p-app-2", { ...coordinator, project: "P-APP-2", sessionId: "s-2" }),
      record("i-1", { role: "initiative", project: null, issue: null, sessionId: "s-3" }),
    ),
  });
  ctx.history([["2026-12-23T09:00:00Z", "phase P-APP-1: spec → issues"]]);
  const question = (text) => ({ questions: [{ question: text }, { question: "SECRET-second" }] });
  ctx.transcript("s-1", [
    typed("07:59", "human", "SECRET-first line"),
    call("08:00", "PushNotification", { message: "Spec | ready\nto read" }),
    typed("08:10", "peer"),
    typed("08:11", "task-notification"),
    queued("08:12", "peer"),
    typed("08:13"),
    call("08:15", "PushNotification", { message: "SECRET-second push" }),
    typed("08:30", "human", "SECRET-reply"),

    call("10:00", "AskUserQuestion", question("Merge now?"), "q-1"),
    result("10:01", "q-1", { error: true }),
    call("10:05", "AskUserQuestion", question("SECRET-again"), "q-2"),
    result("12:00", "q-2", { answers: { again: "SECRET-answer" } }),

    call("13:00", "AskUserQuestion", question(`😀${"x".repeat(120)}`), "q-3"),
    queued("13:15", "human", "SECRET-reply"),

    call("14:00", "PushNotification", { message: "Released" }),
    result("14:01", "q-3"),
  ]);
  ctx.transcript("s-2", [call("08:05", "PushNotification", { message: "Which one?" })]);
  ctx.transcript("s-3", [call("08:06", "PushNotification", {})]);
  const lines = ctx.report(WEEK, "--only", "waits");
  assert.ok(lines.includes("| Slug | Role | Project | Phase | Asked | Via | Answered | By | Hours | Ask |"), lines.join("\n"));
  const search = ["p-app-1", "project", "P-APP-1"];
  const open = ["n/a", "n/a", "n/a"];
  const stillOpen = [
    ["p-app-2", "project", "P-APP-2", "intake", "2026-12-23 09:05", "push", ...open, "Which one?"],
    ["i-1", "initiative", "n/a", "n/a", "2026-12-23 09:06", "push", ...open, "n/a"],
    [...search, "issues", "2026-12-23 15:00", "push", ...open, "Released"],
  ];
  assert.deepEqual(rowsOf(lines, "waits"), [
    [...search, "spec", "2026-12-23 09:00", "push", "2026-12-23 09:30", "typed", "0.5", "Spec / ready to read"],
    ...stillOpen.slice(0, 2),
    [...search, "issues", "2026-12-23 11:00", "question", "2026-12-23 13:00", "question", "2.0", "Merge now?"],
    [...search, "issues", "2026-12-23 14:00", "question", "2026-12-23 14:15", "typed", "0.3", `😀${"x".repeat(99)}`],
    stillOpen[2],
  ]);
  assert.doesNotMatch(lines.join("\n"), /SECRET/);
  assert.deepEqual(rowsOf(ctx.report("today", "--only", "waits"), "waits"), stillOpen);
});

// protects: AC6 and the plan review's addition 1: a command is a test run of the first kind in the list whose runner stands where a command starts, after &&, ||, ;, | or a line break and after (, {, NAME=value, npx, time, exec or a path; the lines of a heredoc's body are no commands, what stands around them is
// fails_when: a runner's name in an argument, a file name, a heredoc or another tool's name counts, one of the listed forms does not, or a << that opens no heredoc hides the lines after it
// no_claim: a suite inside a script file, or a runner behind another word (timeout 60, npx --yes)
test("testKind finds the runner a command starts", () => {
  const kinds = {
    playwright: ["npx playwright test", "cd web && CI=1 npx playwright test --workers=2 | tail -5", "npm test; npx playwright test"],
    vitest: ["vitest", "CI=1 npx vitest run", "NAME='a b' OTHER=\"c d\" time vitest run", "./node_modules/.bin/vitest run src/a.test.ts", "(cd web && vitest)"],
    jest: ["exec jest --ci"],
    mocha: ["true || mocha test/"],
    "node-test": ["node --test", "node --import ./setup.mjs --test test/x.test.mjs", "/opt/bin/node --test x"],
    "npm-script": ["npm test", "cd web && npm test", "npm --prefix web test", "npm --prefix web run test:unit", "npm run e2e", "echo start\nnpm run check-tests", "(npm test) > log 2>&1", "(time npm test)", "{ npm test; } | tail -5"],
  };
  kinds.vitest.push("(CI=1 npx vitest run)", "cat > x.txt <<EOF\nnpm test\nEOF\nnpx vitest", "cat <<'A' <<B > x && vitest\nnpm test\nA\nnpm test\nB", "cat <<<word\nvitest", "echo $((1<<2))\nvitest");
  for (const [kind, commands] of Object.entries(kinds)) for (const command of commands) assert.equal(testKind(command), kind, command);
  const none = ["node --test-reporter=spec x.mjs", "npm run build", "cat test/x.mjs", "git commit -m \"fix vitest\"", "grep -r \"npm test\" .", "npx playwright install", "jest-worker", "vitest.config.ts", "npm install jest", "node x.mjs", "",
    "cat > x.sh <<EOF\nnpx playwright test\nEOF", "cat > x.sh << 'EOF'\nnpm test\n\tEOF\nnpm test\nEOF\nchmod +x x.sh", "cat <<-\"END\"\n\tnpm test\n\tEND", "git commit -m \"$(cat <<'EOF'\nnpm test\nEOF\n)\""];
  for (const command of none) assert.equal(testKind(command), undefined, command);
});

// protects: AC6 and the project rulings: a foreground run ends at its tool result, error or ok; a background run and one Claude Code moved to the background (Background moved) end at the task notification that names them, a user event or a queued one, with the result its exit code gives; what has no notification prints n/a; no text of a command is printed
// fails_when: a background call's or a moved call's immediate result counts as its end, a notification of another task ends a run, an exit code in the command's description is read as the run's, or a command's text reaches the output
// no_claim: that ok means the tests passed (a pipe hides the exit code)
test("flow report prints one row per test run with its end and result", (t) => {
  const ctx = world(t);
  ctx.seed(records(record("app-1-build", { sessionId: "s-1" })));
  const background = { command: "npx vitest run --token=SECRET-token", run_in_background: true };
  const moved = { backgroundTaskId: "b1", timedOutAfterMs: 120000 };
  ctx.transcript("s-1", [
    call("08:00", "Bash", { command: "API_KEY=SECRET-key npm test -- SECRET-file" }, "fails"),
    result("08:01:30", "fails", { error: true }),
    call("08:02", "Bash", { command: "cat test/x.mjs" }, "no-run"),
    call("08:03", "Bash", { command: "node --test" }, "passes"),
    result("08:03:02", "passes"),
    call("08:04", "Bash", background, "told"),
    result("08:04:01", "told", { backgroundTaskId: "b1" }),
    typed("08:05", "task-notification", notice("another", "Background command (exit code 1)")),
    typed("08:06", "peer", notice("told", "Background command (exit code 1)")),
    typed("08:07", "task-notification", notice("told", 'Background command "SECRET exit code 1" completed (exit code 0)')),
    call("08:10", "Bash", background, "told-busy"),
    queued("08:11", "task-notification", notice("told-busy", "Background command failed with exit code 143")),
    call("08:12", "Bash", background, "no-code"),
    typed("08:13", "task-notification", notice("no-code", "Background command was stopped")),
    call("08:14", "Bash", background, "untold"),
    call("08:15", "Bash", { command: "npx playwright test" }, "moved"),
    result("08:17", "moved", moved),
    queued("08:20", "task-notification", notice("moved", "Background command failed with exit code 1")),
    call("08:21", "Bash", { command: "npx playwright test" }, "moved-untold"),
    result("08:23", "moved-untold", moved),
  ]);
  const lines = ctx.report(WEEK, "--only", "tests");
  assert.ok(lines.includes("| Slug | Role | Issue | Kind | Started | Ended | Seconds | Background | Result | load1 start | load1 end |"), lines.join("\n"));
  const row = (kind, started, ended, ...rest) => ["app-1-build", "build", "APP-1", kind, `2026-12-23 ${started}`, ended ? `2026-12-23 ${ended}` : "n/a", ...rest, "n/a", "n/a"];
  assert.deepEqual(rowsOf(lines, "tests"), [
    row("npm-script", "09:00", "09:01", "90", "no", "error"),
    row("node-test", "09:03", "09:03", "2", "no", "ok"),
    row("vitest", "09:04", "09:07", "180", "yes", "ok"),
    row("vitest", "09:10", "09:11", "60", "yes", "error"),
    row("vitest", "09:12", "09:13", "60", "yes", "n/a"),
    row("vitest", "09:14", null, "n/a", "yes", "n/a"),
    row("playwright", "09:15", "09:20", "300", "moved", "error"),
    row("playwright", "09:21", null, "n/a", "moved", "n/a"),
  ]);
  assert.doesNotMatch(lines.join("\n"), /SECRET/);
});

// protects: AC6: the load cells hold load1 of the sample nearest to the start and the end, 90 seconds away at most, also from the next month's file; a load log that cannot be read gives an n/a line and the rows still print
// fails_when: a farther sample or the first one in reach is taken, a run at a month's end loses its load, or a broken log stops the report
// no_claim: that the load came from this run
test("flow report prints the load at the start and the end of a test run", (t) => {
  const ctx = world(t);
  ctx.env.FLOW_NOW = "2027-01-02T08:00:00Z";
  ctx.seed(records(record("app-1-build", { sessionId: "s-1" })));
  const run = (id, from, to) => [call(from, "Bash", { command: "npm test" }, id), result(to, id)];
  ctx.transcript("s-1", [...run("a", "08:00:30", "08:03:30"), ...run("b", "09:00", "09:01:31"), ...run("c", "2026-12-31T23:59:50.000Z", "2027-01-01T00:00:40.000Z")]);
  const load = path.join(ctx.root, "load");
  fs.mkdirSync(load);
  const log = (month, ...samples) => fs.writeFileSync(path.join(load, `${month}.csv`), `${["time,load1", ...samples].join("\n")}\n`);
  log("2026-12", "2026-12-23T07:59:30Z,1", "2026-12-23T08:00:20Z,2.5", "2026-12-23T08:01:30Z,3", "2026-12-23T08:05:00Z,4", "2026-12-23T08:58:29Z,5", "2026-12-23T09:03:01Z,6");
  log("2027-01", "2027-01-01T00:00:30Z,7");
  const cells = () => rowsOf(ctx.report("2026-12-23..2027-01-01", "--only", "tests"), "tests").map((row) => row.slice(-2));
  assert.deepEqual(cells(), [["2.50", "4.00"], ["n/a", "6.00"], ["7.00", "7.00"]]);

  fs.rmSync(path.join(load, "2026-12.csv"));
  fs.mkdirSync(path.join(load, "2026-12.csv"));
  const lines = ctx.report("2026-12-23..2027-01-01", "--only", "tests");
  assert.match(sectionOf(lines, "tests")[3], /^n\/a: the load log: cannot read .*2026-12\.csv: EISDIR/);
  assert.deepEqual(rowsOf(lines, "tests").map((row) => row.slice(-2)), Array(3).fill(["n/a", "n/a"]));
});

// protects: AC9 and the plan review's addition 5: a missing claude home gives one n/a line in each of the three transcript tables and exit 0; a transcript that cannot be read is named and the other sessions' rows still print; lines that are not JSON are skipped and counted
// fails_when: a missing home or one broken transcript stops the report or goes unnoticed, or a broken line hides the lines after it
// no_claim: an event that is JSON in a shape Claude Code does not write today
test("flow report says which transcripts it could not read", (t) => {
  const ctx = world(t);
  ctx.seed(records(record("app-1-build", { sessionId: "s-1" }), record("app-2-build", { sessionId: "s-2" })));
  const events = [call("08:00", "SendMessage", { to: "x", message: "m" }), call("08:01", "PushNotification", { message: "p" }), call("08:02", "Bash", { command: "npm test" })];
  ctx.transcript("s-1", ["{ half an event", "null", "", { type: "user" }, ...events, "{ cut off"]);
  fs.mkdirSync(path.join(ctx.claudeHome, "projects", "-app", "s-2.jsonl"));
  const tables = ["messages", "waits", "tests"];
  const lines = ctx.report(WEEK);
  for (const name of tables) {
    const [, , , unread, skipped, blank] = sectionOf(lines, name);
    assert.match(unread, /^n\/a: the transcript of app-2-build: EISDIR/, name);
    assert.deepEqual([skipped, blank], ["Transcript lines skipped because they are not JSON: 2", ""], name);
    assert.equal(rowsOf(lines, name).length, 1, name);
  }
  ctx.env.FLOW_CLAUDE_HOME = path.join(ctx.root, "nowhere");
  const without = ctx.report(WEEK);
  for (const name of tables) {
    const [, , , unread, , rows] = sectionOf(without, name);
    assert.match(unread, /^n\/a: the transcripts in .*nowhere: ENOENT/, name);
    assert.equal(rows, "no rows in this period", name);
  }
  assert.equal(rowsOf(without, "sessions").length, 2);
});

// protects: rule 5's one pass, line by line: a line ends at a newline only, a character that two reads split stays whole, and the last line counts without a newline
// fails_when: a line separator inside a message (U+2028) cuts an event in two, or a character on the read's edge turns into replacement characters
// no_claim: speed or memory on a long transcript
test("readLines gives the lines of a file larger than one read", (t) => {
  const { root } = setup(t);
  const file = path.join(root, "lines");
  const lines = [`a${"é".repeat(2 ** 20)}`, "", "one\u2028line", "last"];
  fs.writeFileSync(file, lines.join("\n"));
  assert.deepEqual([...readLines(file)], lines);
});

// --- GitHub ---------------------------------------------------------------------------------

// protects: AC7: prs holds one row per pull request that was open in the period, oldest first, with the issue of the session record of that playbook and number, n/a when no record names it; a record that got the number before the pull request was opened (the playbook had another repo then), or has no history entry for it, does not name it; Closed only without a merge
// fails_when: a record of another playbook or of the playbook's earlier repo gives the issue, a merged pull request prints a Closed time, or one that was closed before the period is a row
// no_claim: that GitHub answers in this format
test("flow report prints one row per pull request with its issue", (t) => {
  const ctx = world(t);
  ctx.seed(
    records(
      record("other-build", { playbook: "other", issue: "OTHER-1", pr: 14 }),
      record("app-1-build", { playbook: "test", pr: 12 }),
      record("app-1-review", { playbook: "test", pr: 12 }),
      record("app-3-build", { playbook: "test", issue: "APP-3", pr: 12 }),
      record("p-app-1", { playbook: "test", role: "project", issue: null, pr: 13 }),
      record("app-9-build", { playbook: "test", issue: "APP-9", pr: 12 }),
      record("app-8-build", { playbook: "test", issue: "APP-8", pr: 12 }),
    ),
  );
  ctx.history([
    ["2026-12-20T07:59:59Z", "set app-9-build: pr=12"],
    ["2026-12-20T07:00:00Z", "set app-1-build: pr=10"],
    ["2026-12-20T08:00:00Z", "set app-1-build: pr=12"],
    ["2026-12-20T08:00:01Z", "set app-1-review: pr=12"],
    ["2026-12-20T08:00:02Z", "set app-3-build: branch=dev/app-1 pr=12"],
    ["2026-12-23T08:00:00Z", "set p-app-1: pr=13"],
    ["2026-12-23T08:00:00Z", "set other-build: pr=14"],
  ]);
  ctx.github({
    "pr acme/app": [
      pr(15, "dev/after", { createdAt: "2026-12-28T23:00:00Z" }),
      pr(14, "dev/app-2", { state: "CLOSED", closedAt: "2026-12-24T10:00:00Z" }),
      pr(13, "release"),
      pr(12, "dev/app-1", { state: "MERGED", createdAt: "2026-12-20T08:00:00Z", mergedAt: "2026-12-22T09:30:00Z", closedAt: "2026-12-22T09:30:00Z" }),
      pr(11, "dev/before", { state: "MERGED", createdAt: "2026-12-20T08:00:00Z", mergedAt: "2026-12-21T22:59:59Z", closedAt: "2026-12-21T22:59:59Z" }),
    ],
  });
  const lines = ctx.report(WEEK, "--only", "prs");
  assert.ok(lines.includes("| Playbook | PR | Issue | Head branch | State | Opened | Merged | Closed |"), lines.join("\n"));
  assert.deepEqual(rowsOf(lines, "prs"), [
    ["test", "#12", "APP-1, APP-3", "dev/app-1", "MERGED", "2026-12-20 09:00", "2026-12-22 10:30", "n/a"],
    ["test", "#13", "n/a", "release", "OPEN", "2026-12-23 09:00", "n/a", "n/a"],
    ["test", "#14", "n/a", "dev/app-2", "CLOSED", "2026-12-23 09:00", "n/a", "2026-12-24 11:00"],
  ]);
});

// protects: AC7: ci holds one row per run whose span touches the period, with the pull request that was open on its branch; a run on the base branch has none; a run in progress has n/a for Ended, Seconds and Conclusion
// fails_when: a running run prints its last change as its end, a run outside the period that GitHub listed for the wider dates is a row, or Seconds counts from Created
// no_claim: that updatedAt is the moment the run ended
test("flow report prints one row per workflow run with its pull request", (t) => {
  const ctx = world(t);
  ctx.github({
    "pr acme/app": [pr(12, "dev/app-1")],
    "run acme/app": [
      run(9005, "dev/app-1", { createdAt: "2026-12-28T23:00:00Z", startedAt: "2026-12-28T23:00:00Z", updatedAt: "2026-12-28T23:01:00Z" }),
      run(9004, "dev/app-1", { status: "in_progress", conclusion: "", createdAt: "2026-12-24T09:00:00Z", startedAt: "2026-12-24T09:00:00Z", updatedAt: "2026-12-24T09:00:30Z" }),
      run(9003, "main", { event: "push", attempt: 2, conclusion: "failure" }),
      run(9002, "dev/app-1"),
      run(9001, "dev/app-1", { createdAt: "2026-12-21T22:00:00Z", startedAt: "2026-12-21T22:00:00Z", updatedAt: "2026-12-21T22:59:59Z" }),
    ],
  });
  const lines = ctx.report(WEEK, "--only", "ci");
  assert.ok(lines.includes("| Playbook | Run | Workflow | Event | Head branch | PR | Sha | Attempt | Created | Started | Ended | Seconds | Conclusion |"), lines.join("\n"));
  assert.deepEqual(rowsOf(lines, "ci"), [
    ["test", "9002", "test", "pull_request", "dev/app-1", "#12", "0123456", "1", "2026-12-23 10:00", "2026-12-23 10:00", "2026-12-23 10:01", "95", "success"],
    ["test", "9003", "test", "push", "main", "n/a", "0123456", "2", "2026-12-23 10:00", "2026-12-23 10:00", "2026-12-23 10:01", "95", "failure"],
    ["test", "9004", "test", "pull_request", "dev/app-1", "#12", "0123456", "1", "2026-12-24 10:00", "2026-12-24 10:00", "n/a", "n/a", "n/a"],
  ]);
});

// protects: rule 8: the two listings are the only gh calls, one per repo and table, none for a report without these tables, and runs are asked for from the day before the period to the day after it, never from before 1970, for which GitHub lists no run at all
// fails_when: a report without prs and ci waits for GitHub, two playbooks of one repo ask twice, both tables ask for the pull requests again, or a call reads checks
// no_claim: the 60-second time-out
test("flow report asks GitHub once per repo and table", (t) => {
  const ctx = world(t);
  const prs = "pr list -R acme/app --limit 1000 --state all --json number,state,createdAt,mergedAt,closedAt,headRefName,isCrossRepository";
  const runs = "run list -R acme/app --limit 1000 --created 2026-12-21..2026-12-29 --json databaseId,workflowName,event,headBranch,headSha,attempt,status,conclusion,createdAt,startedAt,updatedAt";
  assert.deepEqual(ctx.ghCalls(WEEK, "--only", "projects,sessions,messages,waits,tests"), []);
  assert.deepEqual(ctx.ghCalls(WEEK, "--only", "prs"), [prs]);
  assert.ok(ctx.ghCalls("99999d", "--only", "ci").some((call) => call.includes(" --created 1970-01-02..2026-12-30 ")));
  ctx.playbook("twin", "https://github.com/acme/app");
  ctx.github({ "pr acme/app": [pr(12, "dev/app-1")] });
  assert.deepEqual(ctx.ghCalls(WEEK).sort(), [prs, runs]);
  assert.deepEqual(rowsOf(ctx.report(WEEK), "prs").map((row) => row.slice(0, 2)), [["test", "#12"], ["twin", "#12"]]);
});

// protects: AC7 and rule 2: what GitHub does not give is said under Limits, per playbook, while the other playbooks' rows and the other tables print with exit 0: a gh that fails (the first line of its error), an answer that is not JSON or not a list, no gh at all, an origin that is not on GitHub, no origin, a config that is not JSON; a template is skipped without a word
// fails_when: one failing repo hides another's rows or stops the report, a failure looks like a period without rows, or the note prints the origin's address with its token
// no_claim: which errors the real gh gives
test("flow report says which repo gave no pull requests or runs", (t) => {
  const ctx = world(t);
  ctx.seed(records(record("app-1-build")));
  ctx.playbook("a-forge", "https://user:SECRET-token@git.example.com/acme/app.git");
  ctx.playbook("b-local", null);
  ctx.playbook("c-template", "git@github.com:acme/template.git", { template: true });
  ctx.playbook("d-broken", "git@github.com:acme/broken.git");
  fs.writeFileSync(path.join(ctx.playbooks, "d-broken", "config.json"), "{ half");
  ctx.playbook("e-denied", "git@github.com:acme/denied.git");
  ctx.playbook("f-html", "git@github.com:acme/html.git");
  ctx.github({
    "pr acme/app": [pr(12, "dev/app-1")],
    "run acme/app": [run(9001, "dev/app-1")],
    "pr acme/denied": "HTTP 401: Bad credentials\nTry: gh auth login",
    "run acme/denied": "HTTP 403: Forbidden",
    "pr acme/html": { text: "<html>" },
    "run acme/html": { text: "{}" },
  });
  const lines = ctx.report(WEEK);
  const notes = (name) => sectionOf(lines, name).filter((line) => /^(n\/a:|playbook)/.test(line));
  const repos = [
    "n/a: playbook a-forge: origin is not a GitHub repo",
    "n/a: playbook b-local: origin is not a GitHub repo",
    `n/a: playbook d-broken: ${path.join(ctx.playbooks, "d-broken", "config.json")} is not valid JSON`,
  ];
  const pullRequests = ["n/a: playbook e-denied: gh pr list: HTTP 401: Bad credentials", "n/a: playbook f-html: gh pr list: the answer is not valid JSON"];
  const withoutReason = (list) => list.map((line) => line.replace(/(is not valid JSON) \(.*\)$/, "$1"));
  assert.deepEqual(withoutReason(notes("prs")), [...repos, ...pullRequests]);
  assert.deepEqual(withoutReason(notes("ci")), [...repos, "n/a: playbook e-denied: gh run list: HTTP 403: Forbidden", "n/a: playbook f-html: gh run list: the answer is not a list", ...pullRequests]);
  for (const name of ["sessions", "prs", "ci"]) assert.equal(rowsOf(lines, name).length, 1, name);
  assert.doesNotMatch(lines.join("\n"), /SECRET|template/);

  ctx.env.FLOW_GH = path.join(ctx.root, "nowhere");
  assert.match(sectionOf(ctx.report(WEEK, "--only", "prs"), "prs").join("\n"), /\nn\/a: playbook test: gh pr list: .*nowhere ENOENT\n/);
});

// protects: AC7: a listing that returns its limit of 1000 rows says so under Limits, in ci also for the pull requests its PR column is matched from
// fails_when: rows that GitHub held back are missing without a word, or 999 rows count as cut
// no_claim: which rows GitHub leaves out
test("flow report says when a listing was cut", (t) => {
  const ctx = world(t);
  const many = (count, row) => Array.from({ length: count }, (_, index) => row(index + 1, "dev/app-1"));
  ctx.github({ "pr acme/app": many(1000, pr), "run acme/app": many(999, run) });
  const cut = "playbook test: gh pr list: the listing was cut at 1000 rows";
  const lines = ctx.report(WEEK, "--only", "prs,ci");
  for (const name of ["prs", "ci"]) assert.deepEqual(sectionOf(lines, name).filter((line) => line.includes("was cut")), [cut], name);
  assert.equal(rowsOf(lines, "prs").length, 1000);
  assert.equal(rowsOf(lines, "ci").length, 999);
});

// protects: rule 8's PR-to-run match: same repo, same head branch, open when the run was created (both ends included); a fork's pull request only takes the runs a pull request started; several that fit give none
// fails_when: a pull request of another repo, opened later or closed earlier is named, a push to main is given to a fork's main, or one of two is picked
// no_claim: a pull request that was closed and opened again in between
test("a run belongs to the pull request that was open on its branch", () => {
  const open = { playbook: "app", number: 1, branch: "dev", opened: 100, closed: undefined };
  const push = { playbook: "app", branch: "dev", event: "push", created: 200 };
  const match = (run, ...prs) => pullRequestOf(run, prs)?.number;
  assert.equal(match(push, open), 1);
  assert.equal(match(push, { ...open, branch: "other" }), undefined);
  assert.equal(match(push, { ...open, playbook: "web" }), undefined);
  assert.equal(match(push, { ...open, opened: 200, closed: 200 }), 1);
  assert.equal(match(push, { ...open, opened: 201 }), undefined);
  assert.equal(match(push, { ...open, closed: 199 }), undefined);
  assert.equal(match(push, { ...open, closed: 150 }, { ...open, number: 2, opened: 160 }), 2);
  assert.equal(match(push, open, { ...open, number: 2 }), undefined);
  const fork = { ...open, branch: "main", fork: true };
  assert.equal(match({ ...push, branch: "main" }, fork), undefined);
  assert.equal(match({ ...push, branch: "main", event: "pull_request" }, fork), 1);
});

// protects: rule 8: the repo's name is read from every form of a github.com remote, and from no other host
// fails_when: a clone over SSH or with a token in its address counts as not on GitHub, or a host that only contains "github.com" counts as GitHub
// no_claim: a host alias from ~/.ssh/config, which reads as another host
test("githubRepo reads the name from a remote's address", () => {
  const addresses = [
    "git@github.com:acme/my.app.git",
    "github.com:acme/my.app",
    "https://github.com/acme/my.app.git\n",
    "https://github.com/acme/my.app/",
    "https://user:token@github.com/acme/my.app.git",
    "https://www.github.com/acme/my.app",
    "ssh://git@github.com/acme/my.app.git",
    "ssh://git@ssh.github.com:443/acme/my.app.git",
    "git://GitHub.com/acme/my.app.git",
  ];
  for (const address of addresses) assert.equal(githubRepo(address), "acme/my.app", address);
  const others = ["", "/srv/git/app.git", "../github.com/acme/app", "https://gitlab.com/acme/app.git", "https://notgithub.com/acme/app", "https://github.com.example.com/acme/app", "https://example.com/github.com/acme/app", "git@example.com:github.com/acme", "https://github.com/acme"];
  for (const address of others) assert.equal(githubRepo(address), undefined, address);
});

// --- what it leaves alone, and what stops it -----------------------------------------------------

// protects: AC8: a report with every table changes nothing (no commit, no file in the state dir with its .git, the load dir, the claude home or the playbooks) and does not wait for a state lock that a live process holds
// fails_when: the report writes a file, refreshes git's index, takes or removes the lock, or waits for it (a command that takes the lock gives up after 45 s with exit 1)
// no_claim: files outside these dirs; what the real gh writes in its own dirs
test("flow report writes nothing and does not wait for the state lock", (t) => {
  const ctx = world(t);
  ctx.seed({ ...project("P-APP-1", "Search"), ...records(record("app-1-build", { sessionId: "s-1" })) });
  ctx.history([["2026-12-23T08:00:00Z", "spawn app-1-build: P-APP-1·APP-1 Search"]]);
  ctx.transcript("s-1", [call("08:00", "SendMessage", { to: "x", message: "m" }), call("08:01", "PushNotification", { message: "p" }), call("08:02", "Bash", { command: "npm test" })]);
  ctx.github({ "pr acme/app": [pr(12, "dev/app-1")], "run acme/app": [run(9001, "dev/app-1")] });
  const load = path.join(ctx.root, "load");
  fs.mkdirSync(load);
  fs.writeFileSync(path.join(load, "2026-12.csv"), "time,load1\n2026-12-23T08:00:00Z,1.00\n");
  // A stat git has not seen: a git command that may refresh its index would write it now.
  fs.utimesSync(path.join(ctx.state, "sessions/app-1-build/record.json"), new Date(), new Date());
  fs.writeFileSync(path.join(ctx.state, ".lock"), JSON.stringify({ pid: process.pid, command: "flow spawn", startedAt: new Date().toISOString() }));

  const before = { files: contents(ctx.root), commits: ctx.commits() };
  const lines = ctx.report(WEEK);
  assert.deepEqual(headings(lines), TABLES);
  for (const name of TABLES) assert.equal(rowsOf(lines, name).length, 1, name);
  assert.deepEqual(contents(ctx.root), before.files);
  assert.deepEqual(ctx.commits(), before.commits);
  assert.equal(ctx.untracked(), "");
});

// protects: AC9: a missing state dir and a history git cannot read stop the report with exit 1 and two lines; a state dir without .git is refused and not read from a repo above it
// fails_when: the report prints rows without the history, shows a stack trace, or reports the history of a parent dir's repo
// no_claim: a history that is damaged further back than git log reads
test("flow report stops without a state dir or a readable history", (t) => {
  const ctx = world(t);
  const refused = (state, first) => {
    const result = ctx.run(["report"], { FLOW_STATE: state });
    assertRefusal(result, { first });
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trimEnd().split("\n").length, 2, result.stderr);
  };
  refused(path.join(ctx.root, "nowhere"), /^flow report: no state dir at .*nowhere$/);
  const inRepo = path.join(ctx.repo, "state");
  fs.mkdirSync(inRepo);
  refused(inRepo, /^flow report: cannot read the history of state dir .*: it is not a git repo$/);
  fs.writeFileSync(path.join(ctx.state, ".git", "HEAD"), "ref: refs/heads/gone\n");
  refused(ctx.state, /^flow report: cannot read the history of state dir .*fatal: /);
});

// protects: rule 2 and the plan review's addition 5: a session record that is not JSON stops the report and is named; a project file that is not JSON, or a projects dir that cannot be listed, gives one n/a line under Limits, and the other projects and tables still print with exit 0
// fails_when: a broken record is left out silently, or a broken project file stops the report or goes unnamed
// no_claim: a record that is JSON with wrong values
test("flow report names a record or a project file it cannot read", (t) => {
  const ctx = world(t);
  ctx.seed({ ...project("P-APP-1", "Search"), "projects/P-APP-2/project.json": "{ half\na file", ...records(record("app-1-build")) });
  const lines = ctx.report("--only", "projects,sessions");
  const [, , limits, note, blank] = sectionOf(lines, "projects");
  assert.match(limits, /^Limits: /);
  assert.equal(note, `n/a: ${path.join(ctx.state, "projects/P-APP-2/project.json")}: not valid JSON`);
  assert.equal(blank, "");
  assert.deepEqual(rowsOf(lines, "projects").map(([name]) => name), ["P-APP-1 Search"]);
  assert.equal(rowsOf(lines, "sessions").length, 1);

  fs.rmSync(path.join(ctx.state, "projects"), { recursive: true });
  fs.writeFileSync(path.join(ctx.state, "projects"), "a file in place of the dir\n");
  const unlisted = ctx.report("--only", "projects,sessions");
  assert.match(sectionOf(unlisted, "projects")[3], /^n\/a: .*\/projects: ENOTDIR/);
  assert.equal(sectionOf(unlisted, "projects").at(-2), "no rows in this period");
  assert.equal(rowsOf(unlisted, "sessions").length, 1);

  const broken = path.join(ctx.state, "sessions/app-1-build/record.json");
  fs.writeFileSync(broken, "{ half\na record");
  const result = ctx.run(["report", "--only", "projects"]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, `flow report: cannot read ${broken}: not valid JSON\nfix: fix the file by hand, or restore it from the state dir's git history\n`);
});
