import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { changeMarker } from "../lib/state.mjs";
import { assertRefusal, setup } from "./helpers.mjs";

const T1 = "2026-10-26T09:00:00Z";
const T2 = "2026-10-26T10:00:00Z";
const T3 = "2026-10-26T11:00:00Z";

function record(slug, fields) {
  return {
    slug,
    name: slug,
    jobId: "00000000",
    sessionId: `session-${slug}`,
    role: "build",
    parentSlug: null,
    parentName: null,
    initiative: null,
    project: null,
    issue: null,
    model: "claude-opus-5-5",
    effort: "high",
    playbook: "test",
    worktree: slug,
    branch: null,
    pr: null,
    status: "running",
    orphanAlertedAt: null,
    cleanedAt: null,
    createdAt: T1,
    ...fields,
  };
}

const step = { model: "opus", effort: "high" };
function planned(id, title, { review = "skip", qa = "skip" } = {}) {
  return { id, title, build: step, review, qa, merge: "self" };
}

function project(id, name, { initiative = null, phase = "running", issues = [] } = {}) {
  return {
    [`projects/${id}/project.json`]: { id, name, initiative, phase, playbook: "test", slug: id.toLowerCase() },
    [`projects/${id}/plan.json`]: { project: id, issues },
  };
}

function initiative(id, name) {
  return { [`initiatives/${id}/initiative.json`]: { id, name, slug: id.toLowerCase(), playbook: "test" } };
}

function seed(ctx, folders, records = []) {
  const files = Object.assign({}, ...folders);
  for (const item of records) files[`sessions/${item.slug}/record.json`] = item;
  ctx.seed(files, "fixture");
}

function snapshot(ctx) {
  const result = ctx.run(["dashboard", "snapshot"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

// The tree as indented lines: kind, id, title, status.
function outline(nodes, depth = 0) {
  return nodes.flatMap((node) => [`${"  ".repeat(depth)}${node.kind} [${node.id}] ${node.title}: ${node.status}`, ...outline(node.children, depth + 1)]);
}

// protects: AC1: the four levels in their order: initiatives by id (I-10 after I-9) with their projects, projects without an initiative after them, Hygiene next to last, "Without a project" last; issues in the plan's order, then the unplanned ones by id under the name of their earliest session; a "skip" step only when a session of that role exists; coordinator sessions are no rows; a node has exactly five fields
// fails_when: any row is missing, added, out of order, under another parent or titled differently
// no_claim: that the titles read well (an unplanned issue shows the whole session name)
test("flow dashboard snapshot prints initiative, project, issue and step in their order", (t) => {
  const ctx = setup(t);
  ctx.init();
  seed(
    ctx,
    [
      initiative("I-10", "Reporting"),
      initiative("I-9", "Imports"),
      project("P-APP-30", "Loose project", { phase: "spec" }),
      project("P-APP-31", "Its initiative folder is gone", { initiative: "I-77", phase: "spec" }),
      project("P-APP-25", "Catalog import", {
        initiative: "I-9",
        issues: [planned("APP-309", "Importer block", { review: step, qa: step }), planned("APP-306", "Feed reader")],
      }),
      project("P-APP-3", "First import", { initiative: "I-9", phase: "closed" }),
      project("H", "Hygiene"),
    ],
    [
      record("i-9", { role: "initiative", initiative: "I-9" }),
      record("p-app-25", { role: "project", initiative: "I-9", project: "P-APP-25" }),
      record("hygiene", { role: "hygiene", project: "H" }),
      record("app-306-build", { project: "P-APP-25", issue: "APP-306" }),
      record("app-306-qa", { role: "qa", project: "P-APP-25", issue: "APP-306", createdAt: T2 }), // the plan says skip
      record("app-1000-build", { project: "P-APP-25", issue: "APP-1000", name: "APP-1000 Late" }),
      record("app-400-review", { role: "review", project: "P-APP-25", issue: "APP-400", name: "APP-400 Not in the plan·review", createdAt: T2 }),
      record("app-400-build", { project: "P-APP-25", issue: "APP-400", name: "APP-400 Not in the plan", createdAt: T1 }),
      record("app-98-build", { project: "H", issue: "APP-98", name: "H·APP-98 Footer year" }),
      record("app-500-build", { project: "P-APP-99", issue: "APP-500", name: "P-APP-99·APP-500 Lost" }),
    ],
  );
  const { format, generatedAt, hash, tree, ...rest } = snapshot(ctx);
  assert.deepEqual(rest, {});
  assert.equal(format, 1);
  assert.equal(generatedAt, ctx.env.FLOW_NOW);
  assert.equal(hash, createHash("sha256").update(JSON.stringify(tree)).digest("hex"));
  assert.deepEqual(outline(tree), [
    "initiative [I-9] Imports: In progress",
    "  project [P-APP-3] First import: Done",
    "  project [P-APP-25] Catalog import: In progress",
    "    issue [APP-309] Importer block: Planned",
    "      step [APP-309/build] Build: Planned",
    "      step [APP-309/review] Review: Planned",
    "      step [APP-309/qa] QA: Planned",
    "    issue [APP-306] Feed reader: In progress",
    "      step [APP-306/build] Build: In progress",
    "      step [APP-306/qa] QA: In progress",
    "    issue [APP-400] APP-400 Not in the plan: In progress",
    "      step [APP-400/build] Build: In progress",
    "      step [APP-400/review] Review: In progress",
    "    issue [APP-1000] APP-1000 Late: In progress",
    "      step [APP-1000/build] Build: In progress",
    "initiative [I-10] Reporting: Planned",
    "project [P-APP-30] Loose project: Planned",
    "project [P-APP-31] Its initiative folder is gone: Planned",
    "initiative [] Hygiene: In progress",
    "  issue [APP-98] H·APP-98 Footer year: In progress",
    "    step [APP-98/build] Build: In progress",
    "initiative [] Without a project: In progress",
    "  issue [APP-500] P-APP-99·APP-500 Lost: In progress",
    "    step [APP-500/build] Build: In progress",
  ]);
  assert.deepEqual(Object.keys(tree[0]), ["kind", "id", "title", "status", "children"]);
});

// protects: AC2: every cell of the status table for steps and issues: no session, running, done, archived, archived then a newer running one, two sessions of the same second ordered by slug (-2 before -10); an issue with every step Planned, mixed, every step Done
// fails_when: any status differs, e.g. an older session decides, or one Done step makes an issue Done
// no_claim: that a session's record is true: a build session stays running while its PR is reviewed
test("a step's status comes from its newest session, an issue's from its steps", (t) => {
  const ctx = setup(t);
  ctx.init();
  const both = { review: step };
  const issues = ["APP-1", "APP-2", "APP-3", "APP-4", "APP-5", "APP-6", "APP-7", "APP-8"].map((id) => planned(id, id, ["APP-7", "APP-8"].includes(id) ? both : {}));
  const of = (issue, fields) => ({ project: "P-APP-1", issue, ...fields });
  seed(ctx, [project("P-APP-1", "Statuses", { issues })], [
    record("app-2-build", of("APP-2", { status: "running" })),
    record("app-3-build", of("APP-3", { status: "done" })),
    record("app-4-build", of("APP-4", { status: "archived" })),
    record("app-5-build", of("APP-5", { status: "running", createdAt: T3 })),
    record("app-5-build-2", of("APP-5", { status: "archived", createdAt: T2 })),
    record("app-6-build-2", of("APP-6", { status: "archived" })),
    record("app-6-build-10", of("APP-6", { status: "running" })),
    record("app-7-build", of("APP-7", { status: "done" })),
    record("app-8-build", of("APP-8", { status: "done" })),
    record("app-8-review", of("APP-8", { role: "review", status: "archived" })),
  ]);
  const found = snapshot(ctx).tree[0].children.map((issue) => [issue.id, issue.status, ...issue.children.map((child) => child.status)]);
  assert.deepEqual(found, [
    ["APP-1", "Planned", "Planned"],
    ["APP-2", "In progress", "In progress"],
    ["APP-3", "Done", "Done"],
    ["APP-4", "Done", "Done"],
    ["APP-5", "In progress", "In progress"],
    ["APP-6", "In progress", "In progress"],
    ["APP-7", "In progress", "Done", "Planned"],
    ["APP-8", "Done", "Done", "Done"],
  ]);
});

// protects: AC2: a project's status is its phase's (each of the five, and none), whatever its issues say; an initiative is Planned without a project or with only Planned ones, Done when all are Done, else In progress; Hygiene without issues is Planned
// fails_when: any status differs, e.g. a closed project with an unfinished issue is not Done
// no_claim: —
test("a project's status comes from its phase, an initiative's from its projects", (t) => {
  const ctx = setup(t);
  ctx.init();
  const running = [record("app-1-build", { project: "P-APP-5", issue: "APP-1" })];
  seed(
    ctx,
    [
      initiative("I-1", "none"),
      initiative("I-2", "planned"),
      project("P-APP-1", "intake", { initiative: "I-2", phase: "intake" }),
      project("P-APP-2", "spec", { initiative: "I-2", phase: "spec" }),
      project("P-APP-3", "issues", { initiative: "I-2", phase: "issues" }),
      project("P-APP-6", "no phase", { initiative: "I-2", phase: null }),
      initiative("I-3", "mixed"),
      project("P-APP-4", "running", { initiative: "I-3", phase: "running" }),
      project("P-APP-5", "closed", { initiative: "I-3", phase: "closed" }),
      initiative("I-4", "planned and done"),
      project("P-APP-7", "closed", { initiative: "I-4", phase: "closed" }),
      project("P-APP-8", "spec", { initiative: "I-4", phase: "spec" }),
      initiative("I-5", "done"),
      project("P-APP-9", "closed", { initiative: "I-5", phase: "closed" }),
      project("H", "Hygiene"),
    ],
    running,
  );
  const found = snapshot(ctx).tree.map((top) => [top.title, top.status, ...top.children.map((child) => `${child.title}: ${child.status}`)]);
  assert.deepEqual(found, [
    ["none", "Planned"],
    ["planned", "Planned", "intake: Planned", "spec: Planned", "issues: Planned", "no phase: Planned"],
    ["mixed", "In progress", "running: In progress", "closed: Done"],
    ["planned and done", "In progress", "closed: Done", "spec: Planned"],
    ["done", "Done", "closed: Done"],
    ["Hygiene", "Planned"],
  ]);
});

// protects: AC3: two snapshots of an unchanged state dir have the same hash, at different times too; flow set status=done changes the hash and the change marker; a snapshot leaves no file, no commit, no lock and calls no claude
// fails_when: the hash holds the time, the marker misses a write, or a snapshot writes anything
// no_claim: that the marker notices a file edited by hand (it makes no commit; the server rebuilds once a minute)
test("the hash and the change marker follow the state dir, and a snapshot writes nothing", (t) => {
  const ctx = setup(t);
  ctx.init();
  seed(ctx, [project("P-APP-1", "One", { issues: [planned("APP-1", "First")] })], [record("app-1-build", { project: "P-APP-1", issue: "APP-1", initiative: null })]);
  process.env.FLOW_STATE = ctx.state;
  t.after(() => delete process.env.FLOW_STATE);
  const files = () => fs.readdirSync(ctx.state, { recursive: true }).filter((name) => !name.startsWith(".git/")).sort();
  const before = { files: files(), commits: ctx.commits(), marker: changeMarker() };
  assert.match(before.marker, /^\d+:\d+/);

  const first = snapshot(ctx);
  const later = JSON.parse(ctx.run(["dashboard", "snapshot"], { FLOW_NOW: "2026-10-27T09:00:00Z" }).stdout);
  assert.equal(later.hash, first.hash);
  assert.notEqual(later.generatedAt, first.generatedAt);
  assert.deepEqual({ files: files(), commits: ctx.commits(), marker: changeMarker() }, before);
  assert.deepEqual(ctx.fakeCalls(), []);

  const set = ctx.run(["set", "app-1-build", "status=done"]);
  assert.equal(set.status, 0, set.stderr);
  assert.notEqual(snapshot(ctx).hash, first.hash);
  assert.notEqual(changeMarker(), before.marker);

  process.env.FLOW_STATE = path.join(ctx.root, "nowhere");
  assert.equal(changeMarker(), null);
});

// protects: an empty state dir gives an empty tree; no state dir, a record that is not JSON, a stray word and an option of the server are two-line refusals with exit 1 and nothing on stdout
// fails_when: a stack trace, exit 0, or half a snapshot on stdout
// no_claim: —
test("flow dashboard snapshot on an empty and on a broken state dir", (t) => {
  const ctx = setup(t);
  assertRefusal(ctx.run(["dashboard", "snapshot"]), { first: /^flow dashboard: state dir .* is not set up$/, fix: /flow init/ });
  ctx.init();
  assert.deepEqual(snapshot(ctx).tree, []);
  assertRefusal(ctx.run(["dashboard", "snapshot", "now"]), { first: /^flow dashboard: unexpected argument "now"$/ });
  assertRefusal(ctx.run(["dashboard", "snapshot", "--port", "4681"]), { first: /^flow dashboard: --port is not an option of flow dashboard snapshot$/ });
  ctx.seed({ "sessions/app-1-build/record.json": "{ broken" });
  const broken = ctx.run(["dashboard", "snapshot"]);
  assertRefusal(broken, { first: /^flow dashboard: .*record\.json is not valid JSON/ });
  assert.equal(broken.stdout, "");
});
