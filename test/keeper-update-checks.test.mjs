// The checks of the keeper's update step, one test each (spec: criterion 6): a check that
// fails holds the update back. The rest of the step is in keeper-update.test.mjs; two
// files, so that they run side by side.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { cloneWorld } from "./clone-helpers.mjs";
import { gitIn } from "./helpers.mjs";

const TAG = "rel-2026-12-30";
const short = (sha) => sha.slice(0, 7);

// Criterion 6 for one check. The first run logs the reason and stores it, the second is
// silent, and a run after change() logs the new reason. Nothing moved in any of them.
function assertHeldBack(w, reason, { change = () => gitIn(w.clone, ["checkout", "-q", "-b", "other"]), next = "on branch other, not main", options } = {}) {
  const before = { head: w.head(), cards: w.cards() };
  const unmoved = (waiting) => {
    assert.deepEqual({ head: w.head(), cards: w.cards() }, before);
    const request = w.requestOf(TAG);
    assert.equal(request.status, "pending");
    assert.equal(request.waiting, waiting);
  };
  assert.deepEqual(w.keeper([], options), [`update ${TAG}: waiting: ${reason}`]);
  unmoved(reason);
  assert.deepEqual(w.keeper([], options), [], "the same reason is logged once");
  unmoved(reason);
  change();
  assert.deepEqual(w.keeper([], options), [`update ${TAG}: waiting: ${next}`], "a new reason is logged");
  unmoved(next);
}

// protects: criterion 6, check 1: a request whose playbook does not load, or names another repo, is held back
// fails_when: the keeper pulls a clone the request is not about, or a missing playbook ends the run
// no_claim: -
test("check 1: the request's playbook must load and name this clone", (t) => {
  const w = cloneWorld(t);
  w.seedRequest(TAG, w.release(TAG));
  w.setPlaybook({ repo: w.repo });
  assertHeldBack(w, "not this clone", {
    change: () => fs.renameSync(path.join(w.playbooks, "test"), path.join(w.playbooks, "gone")),
    next: `playbook test: playbook "test" not found in ${w.playbooks}`,
  });
});

// protects: criterion 6, check 2: a keeper that runs from a linked worktree pulls nothing, even when the playbook names that worktree
// fails_when: the step moves a session worktree's branch
// no_claim: -
test("check 2: the clone must be a main checkout", (t) => {
  const w = cloneWorld(t);
  w.seedRequest(TAG, w.release(TAG));
  const worktree = path.join(w.clone, ".claude", "worktrees", "lane");
  gitIn(w.clone, ["worktree", "add", "-q", "-b", "lane", worktree]);
  w.setPlaybook({ repo: worktree });
  const head = gitIn(worktree, ["rev-parse", "HEAD"]);
  assertHeldBack(w, `${worktree} is a session worktree`, { options: { from: worktree }, change: () => w.setPlaybook({ repo: w.clone }), next: "not this clone" });
  assert.equal(gitIn(worktree, ["rev-parse", "HEAD"]), head);
});

// protects: criterion 6, check 3: a clone on another branch, or on none, is held back
// fails_when: the keeper moves a branch that is not the base branch
// no_claim: -
test("check 3: the clone must be on the base branch", (t) => {
  const w = cloneWorld(t);
  w.seedRequest(TAG, w.release(TAG));
  gitIn(w.clone, ["checkout", "-q", "-b", "my-fix"]);
  assertHeldBack(w, "on branch my-fix, not main", { change: () => gitIn(w.clone, ["checkout", "-q", "--detach"]), next: "on branch (none, detached HEAD), not main" });
});

// protects: criterion 6, check 4: a changed tracked file, staged or not, holds the update back and is named; an untracked file does not
// fails_when: the keeper pulls over the owner's edits, or an untracked file blocks every update
// no_claim: -
test("check 4: no tracked file may be changed", (t) => {
  const w = cloneWorld(t);
  w.seedRequest(TAG, w.release(TAG));
  fs.writeFileSync(path.join(w.clone, "notes.txt"), "untracked\n");
  fs.appendFileSync(path.join(w.clone, "roles", "qa.md"), "my edit\n");
  assertHeldBack(w, "uncommitted: roles/qa.md", {
    change: () => {
      fs.appendFileSync(path.join(w.clone, "roles", "review.md"), "my edit\n");
      gitIn(w.clone, ["add", "roles/review.md"]);
    },
    next: "uncommitted: roles/qa.md, roles/review.md",
  });
  gitIn(w.clone, ["reset", "-q", "--hard"]);
  assert.match(w.keeper()[0], /: pulled /);
  assert.ok(fs.existsSync(path.join(w.clone, "notes.txt")));
});

// protects: criterion 6, check 5: a fetch that fails holds the update back with git's own reason
// fails_when: the keeper goes on with refs from an earlier fetch
// no_claim: how GitHub or ssh word a failure
test("check 5: the fetch must work", (t) => {
  const w = cloneWorld(t);
  w.seedRequest(TAG, w.release(TAG));
  gitIn(w.clone, ["fetch", "-q", "origin"]); // the refs would do; the failing fetch still counts
  const gone = path.join(w.root, "gone.git");
  gitIn(w.clone, ["remote", "set-url", "origin", gone]);
  assertHeldBack(w, `git fetch origin main failed: fatal: '${gone}' does not appear to be a git repository`);
});

// protects: criterion 6, check 6: a tag that is not on origin, or stands for another commit there, holds the update back; a local tag proves nothing
// fails_when: the keeper trusts the request or a local tag
// no_claim: -
test("check 6: the tag on origin must point at the commit", (t) => {
  const w = cloneWorld(t);
  const commit = w.push({ "roles/build.md": "Released.\n" });
  const other = w.push({ "roles/build.md": "Something else.\n" });
  gitIn(w.clone, ["fetch", "-q", "origin"]);
  gitIn(w.clone, ["tag", TAG, commit]);
  w.seedRequest(TAG, commit);
  assertHeldBack(w, `tag ${TAG} is not on origin`, { change: () => w.pushTag(TAG, other, { annotated: true }), next: `tag ${TAG} points at ${short(other)}, not ${short(commit)}` });
});

// protects: criterion 6, check 7: a tagged commit that origin/<base> does not contain is held back
// fails_when: the keeper pulls a commit of an unmerged branch
// no_claim: -
test("check 7: the commit must be on origin's base branch", (t) => {
  const w = cloneWorld(t);
  gitIn(w.work, ["checkout", "-q", "-b", "side"]);
  fs.writeFileSync(path.join(w.work, "roles", "build.md"), "Never merged.\n");
  gitIn(w.work, ["commit", "-q", "-am", "side"]);
  const commit = gitIn(w.work, ["rev-parse", "HEAD"]).trim();
  w.pushTag(TAG, commit);
  gitIn(w.clone, ["fetch", "-q", "--tags", "origin"]);
  w.seedRequest(TAG, commit);
  assertHeldBack(w, `commit ${short(commit)} is not on origin/main`);
});

// protects: criterion 6, check 8: a clone with commits of its own is neither merged nor reset
// fails_when: the keeper makes a merge commit, rebases, or drops the local commit
// no_claim: -
test("check 8: the clone may hold no commit the release lacks", (t) => {
  const w = cloneWorld(t);
  w.seedRequest(TAG, w.release(TAG));
  fs.writeFileSync(path.join(w.clone, "local.txt"), "mine\n");
  gitIn(w.clone, ["add", "-A"]);
  gitIn(w.clone, ["commit", "-q", "-m", "local"]);
  assertHeldBack(w, `${w.clone} has commits the release lacks`);
});

// protects: criterion 6, check 9 (Q2 = B): a release that changes keeper/ or a lib file the keeper loads is held back and the files are named, also a keeper file moved away; after the owner's pull the keeper rebuilds the cards
// fails_when: a new keeper starts running without the owner's preview, a renamed file hides, or the request stays stuck after the owner pulled
// no_claim: that the owner previews
test("check 9: a release that changes the keeper is the owner's to pull", (t) => {
  const w = cloneWorld(t);
  fs.rmSync(path.join(w.work, "lib", "launchd.mjs"));
  const text = (file) => fs.readFileSync(path.join(w.work, file), "utf8");
  const launchd = fs.readFileSync(path.join(w.clone, "lib", "launchd.mjs"), "utf8");
  const commit = w.push({ "keeper/new.mjs": "// new\n", "lib/state.mjs": `${text("lib/state.mjs")}// changed\n`, "lib/tree.mjs": `${text("lib/tree.mjs")}// changed\n`, "lib/moved.mjs": launchd });
  w.pushTag(TAG, commit);
  w.seedRequest(TAG, commit);
  assertHeldBack(w, "changes the keeper: keeper/new.mjs, lib/launchd.mjs, lib/state.mjs; the owner previews and pulls");
});

// protects: criterion 6, check 10: a held state lock holds the pull back with the holder named, once for the same holder and again for another
// fails_when: the clone changes under a running flow command, the keeper waits for the lock without a bound, or takes a live holder's lock
// no_claim: that every flow command finishes within 5 s
test("check 10: the state lock must be free", async (t) => {
  const w = cloneWorld(t);
  w.seedRequest(TAG, w.release(TAG));
  const before = { head: w.head(), cards: w.cards() };
  const lock = path.join(w.state, ".lock");
  const since = new Date().toISOString();
  // This test process is the live holder; it lets go when the reason is in the log, so
  // that the keeper can store it.
  const runHeld = (command) => {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, command, startedAt: since }));
    return w.keeperAsync((log) => /waiting: state is locked/.test(log) && fs.rmSync(lock, { force: true })).finally(() => fs.rmSync(lock, { force: true }));
  };
  const reason = (command) => `state is locked by pid ${process.pid} (${command}, since ${since})`;

  assert.deepEqual(await runHeld("flow spawn"), [`update ${TAG}: waiting: ${reason("flow spawn")}`]);
  assert.equal(w.requestOf(TAG).waiting, reason("flow spawn"));
  assert.deepEqual(await runHeld("flow spawn"), []);
  assert.deepEqual(await runHeld("flow plan"), [`update ${TAG}: waiting: ${reason("flow plan")}`]);
  assert.equal(w.requestOf(TAG).status, "pending");
  assert.deepEqual({ head: w.head(), cards: w.cards() }, before);
});

// protects: a merge git refuses (an untracked file in the way) is a reason to wait, with git's first line, and the state lock is free again
// fails_when: the untracked file is overwritten, or the refusal ends the run or keeps the lock
// no_claim: -
test("a merge git refuses holds the update back", (t) => {
  const w = cloneWorld(t);
  const commit = w.push({ "docs/new.md": "from the release\n" });
  w.pushTag(TAG, commit);
  w.seedRequest(TAG, commit);
  fs.mkdirSync(path.join(w.clone, "docs"));
  fs.writeFileSync(path.join(w.clone, "docs", "new.md"), "mine\n");
  assertHeldBack(w, "merge refused: error: The following untracked working tree files would be overwritten by merge:");
  assert.equal(fs.readFileSync(path.join(w.clone, "docs", "new.md"), "utf8"), "mine\n");
  assert.ok(!fs.existsSync(path.join(w.state, ".lock")));
});
