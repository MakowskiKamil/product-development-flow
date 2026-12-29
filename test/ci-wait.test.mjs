// The CI wait script the example playbook gives every session (playbooks/example/common.md)
// and its Checks API variant (playbooks/example/README.md): taken out of the Markdown and
// run with a fake gh and a fake sleep, so no test waits 60 s or reaches GitHub.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempDir, ROOT } from "./helpers.mjs";

// The bash block that holds ci-wait.sh, without the indent the list item gives it.
function waitScript(file) {
  const text = fs.readFileSync(path.join(ROOT, file), "utf8");
  const scripts = [...text.matchAll(/^( *)```bash\n([\s\S]*?)^\1```$/gm)].filter(([, , body]) => body.includes("# ci-wait.sh"));
  assert.equal(scripts.length, 1, `${file} holds ${scripts.length} ci-wait.sh blocks`);
  const [, indent, body] = scripts[0];
  return body.split("\n").map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line)).join("\n");
}

// Both fakes write their arguments to one log, so the order of sleeps and reads shows.
const FAKE_SLEEP = `#!/bin/bash
echo "sleep $*" >> "$FAKE_LOG"
`;
// The nth poll gets the nth word of FAKE_STATES, the last word from then on. The word is
// what the script's own --jq filter would print; \`pr checks\` turns it into gh's exit code.
const FAKE_GH = `#!/bin/bash
echo "gh $*" >> "$FAKE_LOG"
poll=$(grep -c '^sleep' "$FAKE_LOG")
states=($FAKE_STATES)
state="\${states[$((poll - 1))]:-\${states[\${#states[@]} - 1]}}"
case "$1 $2" in
  "pr view")
    if [ "$state" = no-head ]; then echo "HTTP 403" >&2; exit 1; fi
    echo abc123 ;;
  "run list")
    if [ "$state" = no-runs-read ]; then echo "HTTP 403" >&2; exit 1; fi
    echo "$state" ;;
  "pr checks")
    if [ "$state" = pending ]; then exit 8; fi
    if [ "$state" = none ]; then echo "no checks reported on the 'x' branch" >&2; exit 1; fi ;;
  *) exit 1 ;;
esac
`;

// Runs a wait script on PR 7. states: what each poll finds, in order.
function runWait(t, file, states, args = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-ci-wait-"));
  t.after(() => removeTempDir(dir));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "sleep"), FAKE_SLEEP, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  const script = path.join(dir, "ci-wait.sh");
  fs.writeFileSync(script, waitScript(file));
  const log = path.join(dir, "calls.log");
  // The fakes come first on the PATH, with only the system's own tools behind them.
  const env = { PATH: `${bin}:/usr/bin:/bin`, FAKE_LOG: log, FAKE_STATES: states.join(" ") };
  const result = spawnSync("bash", [script, "7", ...args], { env, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n");
  return { out: result.stdout.trim(), calls, polls: calls.filter((call) => call === "sleep 60").length };
}

// protects: the example's wait script ends when the runs on the PR's head commit have finished, gives a new push two polls to get its runs, and stops at its bound or at a read that fails
// fails_when: the loop ends early on pending runs, waits on without a run, ignores [polls], reads before it sleeps, or calls the Checks API again
// no_claim: that the script's --jq filters turn GitHub's answer into these words (the fake prints the words; the PR that changed them shows a live run)
test("the example's CI wait script polls the workflow runs and stays bounded", (t) => {
  const file = "playbooks/example/common.md";
  const cases = [
    { states: ["pending", "pending", "finished"], polls: 3, out: "wait ended state=finished" },
    { states: ["none", "none", "none"], polls: 3, out: "wait ended state=none" },
    { states: ["none", "pending", "finished"], polls: 3, out: "wait ended state=finished" },
    { states: ["pending"], args: ["2"], polls: 2, out: "wait ended state=pending" },
    { states: ["no-head"], polls: 1, out: "wait ended state=unreadable" },
    { states: ["no-runs-read"], polls: 1, out: "wait ended state=unreadable" },
  ];
  for (const { states, args, polls, out } of cases) {
    const result = runWait(t, file, states, args);
    const what = `${states.join(", ")} ${args ?? ""}`;
    assert.equal(result.out, out, what);
    assert.equal(result.polls, polls, `${what}: ${result.polls} polls`);
    assert.equal(result.calls[0], "sleep 60", `${what}: reads before the first sleep`);
    assert.ok(!result.calls.some((call) => call.startsWith("gh pr checks")), `${what}: calls gh pr checks`);
  }
  const { calls } = runWait(t, file, ["finished"]);
  assert.match(calls[1], /^gh pr view 7 --json headRefOid /);
  assert.match(calls[2], /^gh run list --commit abc123 --json status /);
});

// protects: the Checks API variant in the example's README is a whole script that runs as pasted, with the same bound
// fails_when: a line is lost from the block, or the variant and its prose drift apart (pending is exit 8, two polls without checks)
// no_claim: that a given token may read checks
test("the Checks API variant of the wait script runs as pasted", (t) => {
  const file = "playbooks/example/README.md";
  const cases = [
    { states: ["pending", "pending", "finished"], polls: 3, out: "wait ended rc=0" },
    { states: ["none", "none", "none"], polls: 3, out: "wait ended rc=1" },
    { states: ["pending"], args: ["2"], polls: 2, out: "wait ended rc=8" },
  ];
  for (const { states, args, polls, out } of cases) {
    const result = runWait(t, file, states, args);
    assert.equal(result.out, out, states.join(", "));
    assert.equal(result.polls, polls, `${states.join(", ")}: ${result.polls} polls`);
  }
});
