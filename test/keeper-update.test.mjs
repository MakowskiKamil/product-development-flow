// The keeper's update step (the last step of keeper/flow-keeper.mjs): a copy of the
// keeper in a temp clone, a temp bare origin and a temp state dir (clone-helpers.mjs).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { LIVE_NAMES, cloneWorld } from "./clone-helpers.mjs";
import { FIXED_NOW, gitIn } from "./helpers.mjs";

const TAG = "rel-2026-12-30";
const short = (sha) => sha.slice(0, 7);

// protects: criterion 1: with the switch off, never set or after flow update off, a pending request makes a keeper run neither change the clone nor log an update line
// fails_when: the step runs without "keeperUpdate": true, or logs that it is off
// no_claim: a run under launchd
test("with the switch off the keeper leaves a pending request alone", (t) => {
  const w = cloneWorld(t, { on: false });
  w.seedRequest(TAG, w.release(TAG));
  const head = w.head();
  assert.deepEqual(w.keeper(), []);

  assert.equal(w.flow(["update", "on"]).status, 0);
  assert.equal(w.flow(["update", "off"]).status, 0);
  assert.deepEqual(w.keeper(), []);
  assert.equal(w.head(), head);
  assert.deepEqual(Object.keys(w.requestOf(TAG)).sort(), ["commit", "playbook", "project", "requestedAt", "status", "tag"]);
});

// protects: criterion 15: a state dir without an updates/ folder, with the switch off or on (the time between flow update on and the first request), makes a keeper run exit 0 without an update line and without writing anything, and flow tree works as before
// fails_when: the missing folder ends the run, is logged or is created
// no_claim: older state dirs (compat.test.mjs reads one)
test("a state dir without requests changes nothing for the keeper", (t) => {
  for (const on of [false, true]) {
    const w = cloneWorld(t, { on });
    const before = { state: gitIn(w.state, ["rev-parse", "HEAD"]), head: w.head(), besideState: fs.readdirSync(w.root).sort() };
    assert.deepEqual(w.keeper(), []); // asserts exit 0
    assert.equal(w.flow(["tree"]).status, 0);
    assert.ok(!fs.existsSync(path.join(w.state, "updates")));
    assert.equal(w.untracked(), "");
    assert.deepEqual({ state: gitIn(w.state, ["rev-parse", "HEAD"]), head: w.head(), besideState: fs.readdirSync(w.root).filter((name) => name !== "fake-claude.log").sort() }, before);
  }
});

// protects: spec section 13: a config.json that is not valid JSON, or a keeperUpdate that is not exactly true, counts as off: the step does nothing and logs nothing
// fails_when: a broken config.json stops the keeper run, is logged by the step, or lets the update through; "yes" or 1 counts as on
// no_claim: what other commands say about a broken config.json
test("a broken config.json or another value counts as off", (t) => {
  const w = cloneWorld(t);
  w.seedRequest(TAG, w.release(TAG));
  const head = w.head();
  for (const text of ['{"keeperUpdate": true,', '{"keeperUpdate": "yes"}', '{"keeperUpdate": 1}', "null"]) {
    fs.writeFileSync(path.join(w.state, "config.json"), text);
    assert.deepEqual(w.keeper(), [], text);
    assert.equal(w.head(), head, text);
  }
  assert.equal(w.requestOf(TAG).status, "pending");
});

// protects: criterion 4: one run pulls the clone to exactly the request's commit, rebuilds every live card with the pulled briefs, closes the request with the names whose card changed and logs one line; an annotated tag counts by the commit it stands for; the next run is silent
// fails_when: HEAD is elsewhere, a card keeps the old brief, an archived card changes, a name is missing or extra, or a second line is logged
// no_claim: GitHub (the origin is a local bare repo) and launchd
test("the keeper pulls the clone to the release and rebuilds the cards", (t) => {
  for (const annotated of [false, true]) {
    const w = cloneWorld(t);
    const from = w.head();
    const [, projectCard, archivedCard] = w.cards();
    const commit = w.release(TAG, { annotated });
    w.seedRequest(TAG, commit, { waiting: "an earlier reason" });

    assert.deepEqual(w.keeper(), [`update ${TAG}: pulled ${short(from)}..${short(commit)}; refreshed, 1 card(s) changed; flow update status ${TAG} lists them`]);
    assert.equal(w.head(), commit);
    assert.equal(gitIn(w.clone, ["status", "--porcelain"]), "");
    assert.match(w.card("x-1-build"), /^The build brief of rel-2026-12-30\.$/m);
    assert.deepEqual(w.cards().slice(1), [projectCard, archivedCard]);
    assert.deepEqual(w.requestOf(TAG), { tag: TAG, commit, project: "P-X-1", playbook: "test", requestedAt: FIXED_NOW, status: "done", doneAt: FIXED_NOW, tell: [LIVE_NAMES[0]] });
    assert.equal(w.untracked(), "");
    assert.ok(!fs.existsSync(path.join(w.state, ".lock")), "the state lock is released");

    assert.deepEqual(w.keeper(), []);
  }
});

// protects: criterion 5: with origin/<base> ahead of the release, the clone ends at the release commit
// fails_when: the keeper pulls to the tip of the base branch
// no_claim: -
test("the keeper stops at the release commit, not at the tip of the base branch", (t) => {
  const w = cloneWorld(t);
  const commit = w.release(TAG);
  const tip = w.push({ "roles/build.md": "Not released yet.\n" });
  w.seedRequest(TAG, commit);
  assert.equal(w.keeper().length, 1);
  assert.equal(w.head(), commit);
  assert.equal(gitIn(w.clone, ["rev-parse", "origin/main"]).trim(), tip);
  assert.match(w.card("x-1-build"), /The build brief of rel-/);
});

// protects: a refresh that fails after the pull keeps the pull, leaves the request pending with the first line of the failure, says once where the clone came from, and is tried again
// fails_when: the pull is undone or hidden, the request is closed without rebuilt cards, or a later run does not finish it
// no_claim: -
test("a failed refresh keeps the pull and is tried again", (t) => {
  const w = cloneWorld(t);
  const from = w.head();
  const commit = w.release(TAG);
  w.seedRequest(TAG, commit);
  const record = w.readJson("sessions/p-x-1/record.json");
  w.seed({ "sessions/p-x-1/record.json": { ...record, playbook: "nowhere" } });
  const cards = w.cards();
  const waiting = `refresh failed: flow update: playbook "nowhere" not found in ${w.playbooks}`;

  assert.deepEqual(w.keeper(), [`update ${TAG}: pulled ${short(from)}..${short(commit)}`, `update ${TAG}: waiting: ${waiting}`]);
  assert.equal(w.head(), commit);
  assert.deepEqual(w.cards(), cards);
  assert.equal(w.requestOf(TAG).waiting, waiting);
  assert.equal(w.untracked(), "");
  assert.deepEqual(w.keeper(), []);

  w.seed({ "sessions/p-x-1/record.json": record });
  assert.deepEqual(w.keeper(), [`update ${TAG}: already at ${short(commit)}; refreshed, 1 card(s) changed; flow update status ${TAG} lists them`]);
  assert.equal(w.requestOf(TAG).status, "done");
  assert.ok(!Object.hasOwn(w.requestOf(TAG), "waiting"));
});

// protects: criterion 7: a clone that already contains the commit, at it or past it, is not moved, whatever the release changed; the cards are rebuilt and the request is done
// fails_when: the keeper moves the clone back to the release, holds a keeper release back after the owner's pull, or leaves the request open
// no_claim: -
test("a clone that already has the release is only refreshed", (t) => {
  const w = cloneWorld(t);
  const commit = w.push({ "keeper/new.mjs": "// new\n" });
  w.pushTag(TAG, commit);
  const tip = w.push({ "docs/later.md": "later\n" });
  gitIn(w.clone, ["pull", "-q", "--ff-only"]);
  w.seedRequest(TAG, commit);
  assert.deepEqual(w.keeper(), [`update ${TAG}: already at ${short(commit)}; refreshed, 0 card(s) changed`]);
  assert.equal(w.head(), tip);
  assert.deepEqual(w.requestOf(TAG).tell, []);
  assert.equal(w.requestOf(TAG).status, "done");
});

// protects: criterion 9: --dry-run says what it would do, or the first failing check among 1 to 4, and changes no ref, no file of the state dir and no card
// fails_when: a dry run fetches, merges, rebuilds, takes the lock or stores a reason
// no_claim: the checks after the fetch, which a dry run cannot make
test("--dry-run describes the update and changes nothing", (t) => {
  const w = cloneWorld(t);
  const commit = w.release(TAG);
  w.seedRequest(TAG, commit);
  const everything = () => ({
    refs: gitIn(w.clone, ["for-each-ref"]),
    head: w.head(),
    fetchHead: fs.existsSync(path.join(w.clone, ".git", "FETCH_HEAD")),
    state: gitIn(w.state, ["rev-parse", "HEAD"]),
    stateStatus: w.untracked(),
    besideState: fs.readdirSync(w.root).filter((name) => name !== "fake-claude.log"),
    cards: w.cards(),
  });
  const before = everything();
  // A held lock would make a run that needs it fail after 5 s.
  const lock = path.join(w.state, ".lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, command: "flow spawn", startedAt: new Date().toISOString() }));
  const would = [`update ${TAG}: would fetch origin main, check the tag on origin and pull to ${short(commit)}, then rebuild the cards`];
  assert.deepEqual(w.keeper(["--dry-run"]), would);
  assert.deepEqual(w.keeper(["--dry-run"]), would);
  assert.deepEqual(everything(), before);

  gitIn(w.clone, ["checkout", "-q", "-b", "other"]);
  assert.deepEqual(w.keeper(["--dry-run"]), [`update ${TAG}: waiting: on branch other, not main`]);
  assert.equal(w.requestOf(TAG).waiting, undefined);
  assert.ok(fs.existsSync(lock));
});

// protects: criterion 10: of two pending requests one run finishes the older by requestedAt, the next run the newer
// fails_when: one run takes both, or the order follows the file names
// no_claim: -
test("two requests are finished in two runs, the older first", (t) => {
  const w = cloneWorld(t);
  const older = w.release("z-first");
  const newer = w.release("a-second");
  w.seedRequest("a-second", newer, { requestedAt: "2026-10-26T10:00:00Z" });
  w.seedRequest("z-first", older, { requestedAt: "2026-10-26T09:00:00Z" });
  assert.match(w.keeper().join("\n"), /^update z-first: pulled [^\n]*$/);
  assert.equal(w.head(), older);
  assert.equal(w.requestOf("a-second").status, "pending");
  assert.match(w.keeper().join("\n"), new RegExp(`^update a-second: pulled ${short(older)}\\.\\.${short(newer)};`));
  assert.equal(w.head(), newer);
});

// protects: the step starts nothing once the run budget is used up
// fails_when: a pull starts late in a long run
// no_claim: how long the step itself may take
test("no update starts after the run budget", (t) => {
  const w = cloneWorld(t);
  w.seedRequest(TAG, w.release(TAG));
  const head = w.head();
  assert.deepEqual(w.keeper([], { env: { FLOW_KEEPER_BUDGET_MS: "0" } }), []);
  assert.equal(w.head(), head);
});
