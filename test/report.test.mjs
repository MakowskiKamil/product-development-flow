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
import { assertRefusal, gitIn, setup } from "./helpers.mjs";

const TABLES = ["projects", "sessions", "messages", "waits", "tests", "prs", "ci"];
const NOW = "2026-12-29T08:10:00Z"; // 09:10 in Berlin
const WEEK = "2026-12-22..2026-12-28";
const PERIODS = "periods: today \\| yesterday \\| <n>d \\| YYYY-MM-DD \\| YYYY-MM \\| YYYY-MM-DD\\.\\.YYYY-MM-DD";
const USAGE = "usage: flow report \\[<period>\\] \\[--only <table>\\[,<table>…\\]\\]";

// setup() plus a state dir. ctx.history commits subjects under pinned dates, ctx.report
// runs the command and returns its lines.
function world(t) {
  const ctx = setup(t);
  ctx.init();
  Object.assign(ctx.env, { FLOW_NOW: NOW, TZ: "Europe/Berlin" });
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
  return ctx;
}

const project = (id, name, more = {}) => ({ [`projects/${id}/project.json`]: { id, name, initiative: "I-1", phase: "running", playbook: "test", slug: id.toLowerCase(), ...more } });
const record = (slug, more = {}) => ({ slug, role: "build", project: "P-APP-1", issue: "APP-1", model: "opus", effort: "high", pr: null, status: "running", createdAt: "2026-12-20T07:59:00Z", cleanedAt: null, ...more });
const records = (...list) => Object.fromEntries(list.map((item) => [`sessions/${item.slug}/record.json`, item]));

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

// protects: AC1: without a period the report covers the seven days that end now; when the clocks changed inside the period the first line names both offsets
// fails_when: no argument means today, or a period across a clock change claims one offset for all its times
// no_claim: a period across two clock changes that ends in the offset it began with
test("flow report without a period covers the last seven days", (t) => {
  const ctx = world(t);
  assert.equal(ctx.report()[0], "# flow report: 2026-12-22 09:10 to 2026-12-29 09:10 local (UTC+01:00)");
  assert.equal(ctx.report("2026-10-24..2026-10-26")[0], "# flow report: 2026-10-24 00:00 to 2026-10-26 23:59 local (UTC+02:00, then UTC+01:00)");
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

// --- what it leaves alone, and what stops it -----------------------------------------------------

// protects: AC8: a report with every table changes nothing (no commit, no file in the state dir with its .git, the load dir, the claude home or the playbooks) and does not wait for a state lock that a live process holds
// fails_when: the report writes a file, refreshes git's index, takes or removes the lock, or waits for it (a command that takes the lock gives up after 45 s with exit 1)
// no_claim: files outside these dirs; the tables later changes fill
test("flow report writes nothing and does not wait for the state lock", (t) => {
  const ctx = world(t);
  ctx.seed({ ...project("P-APP-1", "Search"), ...records(record("app-1-build")) });
  ctx.history([["2026-12-23T08:00:00Z", "spawn app-1-build: P-APP-1·APP-1 Search"]]);
  const load = path.join(ctx.root, "load");
  fs.mkdirSync(load);
  fs.writeFileSync(path.join(load, "2026-12.csv"), "time,load1\n2026-12-23T08:00:00Z,1.00\n");
  // A stat git has not seen: a git command that may refresh its index would write it now.
  fs.utimesSync(path.join(ctx.state, "sessions/app-1-build/record.json"), new Date(), new Date());
  fs.writeFileSync(path.join(ctx.state, ".lock"), JSON.stringify({ pid: process.pid, command: "flow spawn", startedAt: new Date().toISOString() }));

  const before = { files: contents(ctx.root), commits: ctx.commits() };
  const lines = ctx.report(WEEK);
  assert.deepEqual(headings(lines), TABLES);
  assert.equal(rowsOf(lines, "sessions").length, 1);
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
