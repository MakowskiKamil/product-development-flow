// flow update (lib/keeperUpdate.mjs): the switch, the request, its status and the finish
// the keeper starts. Run from a copy of flow in a temp clone (clone-helpers.mjs). And the
// wait script the example playbook gives project sessions.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KEEPER_LIB_FILES } from "../lib/keeperUpdate.mjs";
import { LIVE_NAMES, cloneWorld } from "./clone-helpers.mjs";
import { FIXED_NOW, ROOT, assertRefusal, gitIn, removeTempDir } from "./helpers.mjs";

const TAG = "rel-2026-12-30";
const requestArgs = (commit, tag = TAG, project = "P-X-1") => ["update", "request", project, "--commit", commit, "--tag", tag];
const stateOf = (w) => ({ commit: gitIn(w.state, ["rev-parse", "HEAD"]), status: w.untracked() });
const escaped = (text) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

// Exit 1 with exactly this message and fix line, and nothing written.
function assertRefused(w, args, first, fix) {
  const before = stateOf(w);
  assertRefusal(w.flow(args), { first: escaped(`flow update: ${first}`), fix: escaped(`fix: ${fix}`) });
  assert.deepEqual(stateOf(w), before, `${args.join(" ")} wrote to the state dir`);
}

// protects: criterion 2: flow update on and off set and remove only keeperUpdate in config.json, one commit each and none when nothing changes; both refuse a config.json that is not JSON instead of replacing it
// fails_when: defaultPlaybook or archiver is lost, off leaves the key behind, or a broken file is overwritten
// no_claim: that the keeper obeys the switch (keeper-update.test.mjs)
test("flow update on and off change only their key", (t) => {
  const w = cloneWorld(t, { on: false });
  assert.equal(w.flow(["archiver", "Archiver"]).status, 0);
  const others = { defaultPlaybook: "test", archiver: "Archiver" };
  for (const [word, config] of [["off", others], ["on", { ...others, keeperUpdate: true }], ["off", others]]) {
    for (let run = 1; run <= 2; run += 1) {
      const before = stateOf(w);
      const result = w.flow(["update", word]);
      assert.equal(result.stdout, `keeper update: ${word}\n`, result.stderr);
      assert.deepEqual(w.readJson("config.json"), config);
      if (run === 2) assert.deepEqual(stateOf(w), before, `${word} again made a commit`);
    }
  }
  w.seed({ "config.json": "{broken" });
  for (const word of ["on", "off"]) assertRefusal(w.flow(["update", word]), { first: /config\.json is not valid JSON/ });
  assert.equal(fs.readFileSync(path.join(w.state, "config.json"), "utf8"), "{broken");
});

// protects: flow update request writes updates/<tag>.json with the spec's fields and nothing else changes; the same request again prints its status and makes no commit
// fails_when: a field is missing or wrong, or a repeat resets a waiting or done request
// no_claim: -
test("flow update request writes one pending request", (t) => {
  const w = cloneWorld(t);
  const commit = w.release(TAG);
  gitIn(w.clone, ["fetch", "-q", "origin"]);
  const result = w.flow(requestArgs(commit));
  assert.equal(result.stdout, `update ${TAG}: requested\n`, result.stderr);
  assert.deepEqual(w.requestOf(TAG), { tag: TAG, commit, project: "P-X-1", playbook: "test", requestedAt: FIXED_NOW, status: "pending" });
  assert.equal(w.commits()[0], `update ${TAG}: requested`);

  const before = stateOf(w);
  assert.equal(w.flow(requestArgs(commit)).stdout, `${TAG}: pending\n`);
  assert.deepEqual(stateOf(w), before);
});

// protects: criterion 3: each row of the spec's refusal table exits 1 with its message and fix line and writes nothing
// fails_when: a bad request is stored, a message or its fix changes, or a release that changes the keeper is accepted
// no_claim: -
test("flow update request refuses what the keeper could not or must not pull", (t) => {
  const w = cloneWorld(t, { on: false });
  const commit = w.release(TAG);
  const changed = (file) => `${fs.readFileSync(path.join(w.work, file), "utf8")}// changed\n`;
  const keeperCommit = w.push({ "keeper/a.mjs": "1\n", "keeper/b.mjs": "1\n", "keeper/c.mjs": "1\n", "lib/state.mjs": changed("lib/state.mjs"), "lib/tree.mjs": changed("lib/tree.mjs") });
  gitIn(w.clone, ["fetch", "-q", "origin"]);

  const off = ["keeper update is off", "the pull and flow refresh all are the owner's (README: Updating); flow update on turns it on"];
  assertRefused(w, requestArgs(commit), ...off);
  w.seed({ "config.json": "{broken" });
  assertRefused(w, requestArgs(commit), ...off);
  w.seed({ "config.json": { defaultPlaybook: "test", keeperUpdate: true } });

  w.setPlaybook({ repo: w.repo });
  assertRefused(w, requestArgs(commit), "project P-X-1's repo is not the clone flow runs from", "only a release of that clone is pulled by the keeper");
  w.setPlaybook({ repo: w.clone });
  assertRefusal(w.flow(requestArgs(commit, TAG, "P-X-9")), { first: /project P-X-9 does not exist$/ });

  for (const bad of ["abc1234", commit.toUpperCase().replace(/^./, "G"), `${commit}0`, "--exec=x"]) {
    const args = ["update", "request", "P-X-1", `--commit=${bad}`, "--tag", TAG];
    assertRefused(w, args, `--commit ${JSON.stringify(bad)} is not a full commit id`, "give all 40 hex characters: git rev-parse <commit>");
  }
  for (const bad of ["a b", "../x", "rel/1", "", "-x", ".x"]) {
    const args = ["update", "request", "P-X-1", "--commit", commit, `--tag=${bad}`];
    assertRefused(w, args, `--tag ${JSON.stringify(bad)} is not a tag name flow takes`, "use letters, digits, '.', '_' and '-', starting with a letter, a digit or '_'");
  }

  const unknown = "0123456789".repeat(4);
  assertRefused(w, requestArgs(unknown), `commit ${unknown} is unknown in ${w.clone}`, "git fetch origin in your worktree, then again");
  assertRefused(w, requestArgs(keeperCommit), `release ${TAG} changes the keeper: keeper/a.mjs, keeper/b.mjs, keeper/c.mjs, … 1 more`, "the owner previews and pulls (README: Keeper), then run flow update request again");

  assert.equal(w.flow(requestArgs(commit)).status, 0);
  assertRefused(w, requestArgs(keeperCommit), `update ${TAG} is already requested for commit ${commit}, not ${keeperCommit}`, `a tag names one commit; flow update status ${TAG} shows that request`);

  // The owner pulled the keeper release: now only the cards are left, so it is accepted.
  gitIn(w.clone, ["merge", "-q", "--ff-only", keeperCommit]);
  assert.equal(w.flow(requestArgs(keeperCommit, "rel-keeper")).stdout, "update rel-keeper: requested\n");
});

// protects: a wrong word, a missing or extra argument and an option of another word are refused with the usage line
// fails_when: flow update guesses, or request runs without --commit or --tag
// no_claim: -
test("flow update refuses arguments it does not know", (t) => {
  const w = cloneWorld(t, { on: false });
  const cases = [
    [["update"], "no update command given"],
    [["update", "pull"], 'unknown update command "pull"'],
    [["update", "on", "now"], 'unexpected argument "now"'],
    [["update", "request", "--commit", "x", "--tag", "y"], "flow update request needs a project"],
    [["update", "request", "P-X-1", "--tag", "y"], "flow update request needs --commit"],
    [["update", "request", "P-X-1", "--commit", "x"], "flow update request needs --tag"],
    [["update", "finish"], "flow update finish needs a tag"],
    [["update", "status", "--tag", "y"], "--tag is not an option of flow update status"],
  ];
  for (const [args, first] of cases) assertRefusal(w.flow(args), { first: escaped(`flow update: ${first}`), fix: /^fix: usage: flow update on \| off \| request / });
});

// protects: criterion 11: flow update status <tag> prints pending, waiting with its reason, or done with the tell block flow refresh prints, and exits 1 for an unknown tag; without a tag it prints the switch, the open requests and the newest done one
// fails_when: a state prints another line, the tell block differs from flow refresh's, or an older done request is listed
// no_claim: -
test("flow update status prints the three states", (t) => {
  const w = cloneWorld(t);
  const commit = "a".repeat(40);
  const status = (...args) => {
    const result = w.flow(["update", "status", ...args]);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.equal(status(), "keeper update: on\n");
  const done = (tag, doneAt, tell) => w.seedRequest(tag, commit, { status: "done", doneAt, tell });
  w.seedRequest("r3", commit, { requestedAt: "2026-10-26T11:00:00Z" });
  w.seedRequest("r4", commit, { requestedAt: "2026-10-26T12:00:00Z", waiting: "on branch x, not main" });
  done("r1", "2026-10-26T09:05:00Z", []);
  done("r2", "2026-10-26T10:05:00Z", LIVE_NAMES);
  assert.equal(status("r3"), "r3: pending\n");
  assert.equal(status("r4"), "r4: waiting: on branch x, not main\n");
  assert.equal(status("r1"), "r1: done 2026-10-26T09:05:00Z, 0 card(s) changed\n");

  // The same block as flow refresh, for the same two sessions.
  fs.appendFileSync(path.join(w.clone, "roles", "build.md"), "\nchanged\n");
  fs.appendFileSync(path.join(w.clone, "roles", "project.md"), "\nchanged\n");
  const refresh = w.flow(["refresh", "all"]).stdout;
  const tell = refresh.slice(refresh.indexOf("tell:"));
  assert.equal(tell.split("\n").length, 4, refresh);
  assert.deepEqual(status("r2").slice(status("r2").indexOf("tell:")).split("\n").sort(), tell.split("\n").sort());
  assert.match(status("r2"), /^r2: done 2026-10-26T10:05:00Z, 2 card\(s\) changed\ntell:\n/);

  assert.equal(status(), ["keeper update: on", "r2: done 2026-10-26T10:05:00Z, 2 card(s) changed", "r3: pending", "r4: waiting: on branch x, not main", ""].join("\n"));
  for (const tag of ["r9", "../config"]) assertRefusal(w.flow(["update", "status", tag]), { first: escaped(`flow update: no update request ${JSON.stringify(tag)}`) });
  w.seed({ "updates/bad.json": { tag: "bad" } });
  assertRefusal(w.flow(["update", "status", "bad"]), { first: /updates\/bad\.json is not an update request$/ });
});

// protects: flow update finish rebuilds the live cards and closes the request in one commit; it refuses an unknown or done request, and one whose commit the clone does not hold
// fails_when: a request is closed before the pull or twice, or cards and request land in two commits
// no_claim: that only the keeper calls it (flow has no caller identity)
test("flow update finish closes a pending request once the clone has its commit", (t) => {
  const w = cloneWorld(t);
  const commit = w.release(TAG);
  gitIn(w.clone, ["fetch", "-q", "origin"]);
  w.seedRequest(TAG, commit);
  assertRefused(w, ["update", "finish", "r9"], 'no update request "r9"', "flow update status lists the requests");
  assertRefused(w, ["update", "finish", TAG], `${w.clone} does not hold commit ${commit}`, "the keeper pulls it first, on its next run");

  gitIn(w.clone, ["merge", "-q", "--ff-only", commit]);
  const commits = w.commits().length;
  const result = w.flow(["update", "finish", TAG]);
  assert.equal(result.stdout, `${TAG}: done ${FIXED_NOW}, 1 card(s) changed\ntell:\n  ${LIVE_NAMES[0]}\n`, result.stderr);
  assert.equal(w.commits().length, commits + 1);
  assert.match(w.card("x-1-build"), /The build brief of rel-/);
  assertRefused(w, ["update", "finish", TAG], `update ${TAG} is already done`, `flow update status ${TAG}`);
});

// protects: criterion 8: a finish that fails while rebuilding leaves the request pending and the state dir at its last commit, cards written before the failure included
// fails_when: half of the cards are new, or the request says done
// no_claim: -
test("a finish that fails while rebuilding changes nothing", (t) => {
  const w = cloneWorld(t);
  const commit = w.release(TAG);
  gitIn(w.clone, ["pull", "-q", "--ff-only"]);
  w.seedRequest(TAG, commit);
  // p-x-1 is rebuilt first and gets a new card; x-1-build then fails.
  fs.appendFileSync(path.join(w.clone, "roles", "project.md"), "\nchanged\n");
  w.seed({ "sessions/x-1-build/record.json": { ...w.readJson("sessions/x-1-build/record.json"), playbook: "nowhere" } });
  const before = { ...stateOf(w), cards: w.cards() };
  assertRefusal(w.flow(["update", "finish", TAG]), { first: /^flow update: playbook "nowhere" not found/ });
  assert.deepEqual({ ...stateOf(w), cards: w.cards() }, before);
  assert.equal(w.requestOf(TAG).status, "pending");
});

// protects: spec section 13: flow update finish run from another checkout, such as a session worktree of the clone, refuses and writes nothing
// fails_when: the cards are rebuilt from a worktree's briefs
// no_claim: flow refresh, which has no such check
test("flow update finish refuses from another checkout", (t) => {
  const w = cloneWorld(t);
  const commit = w.release(TAG);
  gitIn(w.clone, ["pull", "-q", "--ff-only"]);
  w.seedRequest(TAG, commit);
  const worktree = path.join(w.clone, ".claude", "worktrees", "lane");
  gitIn(w.clone, ["worktree", "add", "-q", "-b", "lane", worktree]);
  const before = stateOf(w);
  assertRefusal(w.flow(["update", "finish", TAG], { from: worktree }), { first: /^flow update: project P-X-1's repo is not the clone flow runs from$/ });
  assert.deepEqual(stateOf(w), before);
  assert.equal(w.flow(["update", "finish", TAG]).status, 0);
});

// Every lib file a module loads, itself or through another one, as repo paths.
function libFilesLoadedBy(entry) {
  const seen = new Set([entry]);
  for (const file of seen) {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    // import … from "./x.mjs", export … from "./x.mjs", import "./x.mjs", import("./x.mjs")
    for (const [, target] of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g)) seen.add(path.posix.join(path.posix.dirname(file), target));
  }
  seen.delete(entry);
  return [...seen].sort();
}

// protects: criterion 12: KEEPER_LIB_FILES is exactly the set of files keeper/flow-keeper.mjs loads through its imports
// fails_when: the keeper, or a file it loads, gets or loses an import and the list does not follow
// no_claim: files read at run time (templates, the plist) and code the keeper starts as another process
test("the keeper-file list equals what the keeper imports", () => {
  const loaded = libFilesLoadedBy("keeper/flow-keeper.mjs");
  assert.ok(loaded.length >= 9, `only ${loaded.length} files found`);
  assert.deepEqual([...KEEPER_LIB_FILES].sort(), loaded);
});

// The one bash block of the example's project.md that holds the script, without its indent.
function updateWaitScript() {
  const text = fs.readFileSync(path.join(ROOT, "playbooks", "example", "project.md"), "utf8");
  const scripts = [...text.matchAll(/^( *)```bash\n([\s\S]*?)^\1```$/gm)].filter(([, , body]) => body.includes("# update-wait.sh"));
  assert.equal(scripts.length, 1);
  const [, indent, body] = scripts[0];
  return body.split("\n").map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line)).join("\n");
}

// protects: criterion 13: the example's update-wait script reads flow update status every 60 s, ends at done, stops after 20 polls and prints the last status line, not the names
// fails_when: it ends on pending, waiting or a failed read, takes another tag's done, or polls without a bound
// no_claim: that a session starts it (the fakes stand in for flow and sleep)
test("the example's update wait ends at done or after 20 polls", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-update-wait-"));
  t.after(() => removeTempDir(dir));
  const script = path.join(dir, "update-wait.sh");
  fs.writeFileSync(script, updateWaitScript());
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "sleep"), '#!/bin/bash\necho "sleep $*" >> "$FAKE_LOG"\n', { mode: 0o755 });
  // Prints the status until poll $FAKE_DONE_AT, done from then on.
  fs.writeFileSync(
    path.join(bin, "flow"),
    `#!/bin/bash
echo "flow $*" >> "$FAKE_LOG"
if [ "$(grep -c '^sleep' "$FAKE_LOG")" -ge "$FAKE_DONE_AT" ]; then printf 'r1: done 2026-10-26T09:00:00Z, 1 card(s) changed\\ntell:\\n  A name\\n'; exit 0; fi
echo "$FAKE_STATUS"; exit "$FAKE_EXIT"
`,
    { mode: 0o755 },
  );
  const run = (index, { doneAt = 99, status = "r1: pending", exit = 0, args = [] }) => {
    const log = path.join(dir, `calls-${index}.log`);
    const env = { PATH: `${bin}:/usr/bin:/bin`, FAKE_LOG: log, FAKE_DONE_AT: String(doneAt), FAKE_STATUS: status, FAKE_EXIT: String(exit) };
    const result = spawnSync("bash", [script, "r1", ...args], { env, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    const calls = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.deepEqual(calls.slice(0, 2), ["sleep 60", "flow update status r1"]);
    return [calls.filter((call) => call === "sleep 60").length, result.stdout];
  };
  const done = "wait ended r1: done 2026-10-26T09:00:00Z, 1 card(s) changed\n";
  assert.deepEqual(run(1, { doneAt: 1 }), [1, done]);
  assert.deepEqual(run(2, { doneAt: 3, status: "r1: waiting: on branch x, not main" }), [3, done]);
  assert.deepEqual(run(3, { status: "r1: waiting: refresh failed: r1: done " }), [20, "wait ended r1: waiting: refresh failed: r1: done \n"]);
  assert.deepEqual(run(4, { status: "state is locked", exit: 1, args: ["2"] }), [2, "wait ended state is locked\n"]);
});
