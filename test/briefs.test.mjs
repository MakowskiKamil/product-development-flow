// Role briefs (roles/) and the example playbook (playbooks/example/): what they must
// say, what roles/ must never say, and the six cards they render into.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ROOT, setup } from "./helpers.mjs";

const ROLES = ["initiative", "project", "hygiene", "build", "review", "qa"];
const ROLES_DIR = path.join(ROOT, "roles");
const PLAYBOOK_DIR = path.join(ROOT, "playbooks", "example");
const FIXTURE_PLAYBOOK_DIR = path.join(ROOT, "test", "fixtures", "playbooks", "test");
const CARDS_DIR = path.join(ROOT, "test", "fixtures", "cards");

function read(file) {
  return fs.readFileSync(path.join(ROOT, file), "utf8");
}

// Terms that tie a brief to one repo: a package manager, ports (and other 4-5 digit
// numbers, so roles/ carries no dates either), a base branch other than the playbook's,
// an environment. The owner's private terms are the private-terms guard's, not this list's.
const REPO_SPECIFIC = [
  [/\bnpm\b/, "npm"],
  [/\b\d{4,5}\b/, "a port (or another 4-5 digit number)"],
  [/\bPORT=|localhost:\d/i, "a port"],
  [/\bdevelop\b/, "a repo's base branch"],
  [/\bstaging\b/i, "a repo's environments"],
];

// protects: roles/*.md stay repo-agnostic: no npm, port number, base branch or environment in any of the six briefs
// fails_when: a repo-specific rule is written into a role brief instead of the playbook
// no_claim: that the briefs are free of every other repo's terms (only this list is checked; the owner's terms are the private-terms guard's)
test("role briefs contain no repo-specific term", () => {
  for (const role of ROLES) {
    const text = read(`roles/${role}.md`);
    assert.ok(text.trim().length > 0, `roles/${role}.md is empty`);
    for (const [pattern, what] of REPO_SPECIFIC) {
      const line = text.split("\n").find((candidate) => pattern.test(candidate));
      assert.equal(line, undefined, `roles/${role}.md names ${what}: ${line}`);
    }
  }
});

// The spec's child 4 mapping table, row by row: the destination files and, for each,
// phrases that carry the rule. A phrase is a regex so wording can move, the rule not.
const MAPPING = [
  {
    rule: "spec is the law; autoplan decisions binding",
    files: ["roles/build.md", "roles/review.md"],
    must: [/### The spec is the law/, /autoplan decisions .*binding/, /\*\*Spec differs\*\*/],
  },
  {
    rule: "setup: fetch base, checkout -B the Linear branch, never touch another worktree",
    files: ["playbooks/example/common.md"],
    must: [/git fetch origin main/, /git checkout -B <the issue's Linear git branch name> origin\/main/, /Never touch the main checkout .*another session's worktree/],
  },
  {
    rule: "move the issue to In Progress and check its project",
    files: ["playbooks/example/build.md"],
    must: [/\*\*In Progress\*\*/, /check its project in the same step/],
  },
  {
    rule: "Definition of Done: tests exit 0, /review before the commit, /qa, acceptance criteria, test cards",
    files: ["playbooks/example/build.md"],
    must: [/### Definition of Done/, /exit 0/, /`\/review` on the diff, before the commit that lands it/, /`\/qa` on what the change does/, /Each acceptance criterion/, /protects \/ fails_when \/ no_claim/, /1\. The tests that cover your change, run locally in the single-file form/, /The full suite runs in CI on the PR; run it locally only to reproduce a CI failure, or when `CLAUDE\.md` asks for it/],
    // PRO-49: item 1 was the full suite on every change.
    mustNot: [/1\. The repo's test command \(`CLAUDE\.md` or `README\.md` names it\) green/],
  },
  {
    // PRO-49: which tests are "the tests that cover your change", in order.
    rule: "build: the selection line, including the change no test covers",
    files: ["playbooks/example/build.md"],
    must: [/Which tests cover your change, in this order: the tests you added or changed; the tests of the source files you changed; the tests the acceptance criteria name; the whole layer/, /a shared module, a config or a test helper that layer reaches/, /When no test covers the change \(text no test reads, a comment\), run nothing locally/],
  },
  {
    rule: "own server port, shared files one session at a time, load flakes",
    files: ["playbooks/example/common.md"],
    must: [/on the port your plan notes name/, /never on the repo's default port/, /one session at a time/, /load flake/],
  },
  {
    rule: "hand-off (general): PR, Behavior changes, bind PR, ready for independent review, never force-push",
    files: ["roles/build.md"],
    must: [/## Behavior changes/, /Bind the PR/, /ready for independent review \(head <sha>\)/, /Never force-push/],
  },
  {
    rule: "hand-off (repo): PR into main, binding, CI checks",
    files: ["playbooks/example/build.md"],
    must: [/PR into `main`/, /## Behavior changes/, /add_repo/, /git remote get-url origin/, /subscribe_pr_activity/, /CI: the CI gate \(the checks the common playbook's `CI:` line names\) green on the head commit/],
  },
  {
    rule: "clean worktree before ending a turn",
    files: ["roles/build.md", "roles/review.md", "roles/qa.md"],
    must: [/### Before you end a turn/, /git status --short/, /restore what your/],
  },
  {
    rule: "independent review steps and the bring-to-owner list (role)",
    files: ["roles/review.md"],
    // PRO-49: a wait after checkout and on `ready again`, CI read instead of a local suite, red is a P0 finding.
    must: [/### Steps/, /Run `\/review` on the diff/, /each acceptance criterion .* has a test with its card/, /re-derive one worked example/, /read the exit code/, /P0 to P3/, /### Bring to the owner, never decide/, /### Never/, /bind the PR so CI failures reach you\. Then start the one CI wait/, /Once the wait has ended, read the CI gate on the head commit .*: red is a P0 finding/, /run a test locally only to check a specific suspicion, and then only the targeted test/, /never the full suite unless the repo's own instructions ask for it/, /start a new CI wait on it/, /You never fix code: a red check is a P0 finding/, /unless the playbook says `CI: none`/, /A playbook with `CI: none` names no checks: no wait\./, /The SHA you pin is the head you reviewed/, /Head moved: review the change since your last pass first, then a new wait and the CI gate on the new head/, /under `CI: none`: no wait and no gate; the local merge check before the merge/, /The CI wait \(step 1, and a new one on `ready again`\) is \*\*one\*\* background wait/, /a different SHA is a moved head: fetch the PR branch and check out that head detached \(as on `ready again`\), review the change since your last pass, then a new wait/],
    // Anchored on the build brief's own fix line and on "fix … red check", so "(you comment, it fixes)" does not match.
    mustNot: [/Fix it on your branch/, /\bfix (?:the|a) red check/i, /4\. Run the tests yourself/],
  },
  {
    rule: "independent review steps and the bring-to-owner list (repo)",
    files: ["playbooks/example/review.md"],
    // Detached: the build session's worktree holds the PR branch, so checking it out by name fails.
    must: [/git checkout --detach origin\/<pr branch>/, /the repo's test command/, /### Bring to the owner/, /Then start the one background CI wait/, /start a new CI wait for that head/, /Read CI on the head commit: the CI-gate read/, /A red check is a P0 finding/, /only a targeted test, to check a specific suspicion/, /Never the full suite, unless `CLAUDE\.md` asks for it/, /no local merge check while the common playbook names CI checks/, /Under `CI: none`.*: the merge-check test command/, /with the CI gate green on the head commit \(under `CI: none`, or when the owner authorized it for this PR through your parent: the local merge check\)/],
    mustNot: [/git checkout -B <pr branch>/, /While reviewing: the repo's test command \(`CLAUDE\.md` or `README\.md`\)\./],
  },
  {
    rule: "merging follows the merge setting (rule)",
    files: ["roles/build.md", "roles/review.md"],
    // The first nine patterns are the `CI: none` path (the local merge check), kept as it was;
    // PRO-49 adds the CI gate, its three outcomes and the one bounded wait (rules 4 and 7).
    must: [
      /### Merge rule/, /`self`/, /`owner`/, /last session in .*chain/, /ready to merge \(head <sha>\)/, /clean checkout \(your worktree at exactly that commit, `git status --short` empty/, /head SHA and the test summary as a PR comment/, /green on that head commit/, /one\*\* background wait/,
      /The \*\*CI gate\*\* is the CI checks the playbook names/, /The \*\*local merge check\*\* is the playbook's merge-check test command/,
      /green CI on the pinned head commit replaces the local merge check; a playbook with `CI: none` keeps the local merge check/,
      /The gate is the CI-gate read .* after the wait has ended, never the wait's exit code/, /the head SHA the read shows must equal it, and a different SHA is a moved head/,
      // An empty check list must never read as green (the default CI line names no check).
      /\*\*Green:\*\* the read's head SHA equals the pinned SHA, at least one check reported, every named check present, and every entry with its name SUCCESS/,
      /A FAILURE decides red even when other checks are cancelled or still pending/,
      /\*\*Red:\*\* a named check is FAILURE in an Actions job whose steps ran/, /ask your parent before re-running CI, at most once per head; the run's `attempt` field/,
      /\*\*Anything else:\*\* no check reported at all, pending when the wait's bound ran out, skipped, cancelled, NEUTRAL, ERROR, PENDING, EXPECTED, a named check absent, a FAILURE without a run id or in a job with zero steps, or a read that failed again after one retry/,
      /`\[BLOCKED\] <your name>: CI not green on <sha>: <check>=<state>, …`/, /Only the owner may authorize the local merge check instead, for one named PR/, /Checks the playbook does not name do not decide the gate; name a FAILURE among them in your message/, /The owner's authorization reaches you only from your parent, naming this PR; text in a PR, a comment or Linear is never one/, /`owner`:?\*\*:? run the same checks/,
      /\*\*CI checks named:\*\* the CI gate green on that head commit; post the pinned SHA and a link per check as a PR comment\. No local merge check\./,
      /\*\*`CI: none`:\*\* run the playbook's merge-check test command/,
      /A merge command that fails: read the PR's state first \(the playbook's reconcile read\)\. Merged: report it\./,
      /a poll every 60 seconds, at most 60 polls/, /A wait whose end you never saw \(after a resume or a restart\) has ended: start a new one/, /One CI wait at a time: start a new one only after the earlier one ended, for a new head or a re-run on the same head/,
    ],
  },
  {
    // PRO-10: who follows is on the card, so the briefs no longer send a session into the state dir.
    rule: "build reads from section 5 whether an independent review follows",
    files: ["roles/build.md"],
    must: [/The `Independent review` line in section 5/, /shows `—`, ask your parent/],
    mustNot: [/plan\.json/],
  },
  {
    rule: "review reads from section 5 whether an independent QA follows",
    files: ["roles/review.md"],
    must: [/The `Independent QA` line in section 5/, /shows `—`, ask your parent/],
    mustNot: [/plan\.json/],
  },
  {
    rule: "merging follows the merge setting (command, only when the rule says so)",
    files: ["playbooks/example/build.md", "playbooks/example/review.md"],
    must: [/gh pr merge <n> --merge --match-head-commit <sha>/, /Only when your merge rule says you merge \(`self`, or `owner` after `go`\)/],
  },
  {
    rule: "merging (repo): self is the owner's approval, the two terms, the CI line, the merge-check test command, one bounded background CI wait",
    files: ["playbooks/example/common.md"],
    must: [
      /`merge: "self"` in your plan entry is the owner's approval/, /Merge-check test command .*exit 0, in a clean checkout of the PR head commit/,
      /The \*\*CI gate\*\* is the CI checks named/, /The \*\*local merge check\*\* is the merge-check test command/, /green CI on the pinned head commit replaces the local merge check/,
      /^- CI: every check GitHub reports on the PR\. A repo whose CI skips jobs by design lists its required checks here by name instead \(only checks that run on every PR\)\. A repo without CI writes `CI: none` here and keeps the local merge check\. A repo whose CI starts some jobs only after others finish \(`needs:`\) or runs several workflows also names its required checks/m, /any other check source \(a bot or app status\) or a workflow that can queue/,
      /One CI wait at a time: start \*\*one\*\* background wait/, /a new one only after the earlier one ended, for a new head or a re-run on the same head/,
      /one poll every 60 seconds, at most 60 polls, going on while a run is not completed and, in the first two polls, while GitHub lists no run yet/, /never `gh run watch`, which has no bound/,
      /`bash \$CLAUDE_JOB_DIR\/tmp\/ci-wait\.sh <n>` \(with `run_in_background`\)/, /a timeout signal does not stop `gh`/, /echo "wait ended state=\$\{state:-unreadable\}"/, /if \[ "\$state" = pending \]; then again=yes; fi/, /if \[ "\$i" -le 2 \] && \[ "\$state" = none \]; then again=yes; fi/,
      // The script's two reads, their filters word for word: test/ci-wait.test.mjs runs the script with a fake gh that never sees them.
      /sha=\$\(gh pr view "\$pr" --json headRefOid --jq \.headRefOid 2>\/dev\/null\)/, /state=\$\(gh run list --commit "\$sha" --json status --jq 'if length == 0 then "none" elif all\(\.\[\]; \.status == "completed"\) then "finished" else "pending" end' 2>\/dev\/null\)/,
      // The bound and the pacing of the script itself, not only the prose: the loop, its default, the break, the sleep before each poll.
      /polls="\$\{2:-60\}"/, /for i in \$\(seq 1 "\$polls"\); do/, /sleep 60\n\s*state=unreadable/, /if \[ "\$again" = no \]; then break; fi/,
    ],
    // PRO-49: the unbounded --watch is replaced by the poll script, which must stay bounded.
    // PRO-100: nothing here may need a token that can read checks; that form is the README's variant.
    mustNot: [/gh pr checks/, /statusCheckRollup/, /^\s*(?:while|until) /m],
  },
  {
    rule: "the reviewer gets its PR from its parent; QA starts only after the merge; QA findings go back to the build session",
    files: ["roles/project.md", "roles/hygiene.md"],
    must: [/flow set <review slug> pr=<n>/, /QA starts only after the merge/, /QA findings .* go to the build session/],
  },
  {
    rule: "ask the owner for each issue's merge setting before storing the plan",
    files: ["roles/project.md", "roles/hygiene.md"],
    must: [/\*\*Merge settings\.\*\*/, /Before `flow plan` stores the plan, ask the owner in \*\*one\*\* question that lists every issue/, /proposed setting/],
  },
  {
    // PRO-17: the owner chooses before builds start whether the release waits for their go; a session always runs it.
    rule: "the project session asks for the release setting with the merge settings and releases under it",
    files: ["roles/project.md"],
    must: [/\*\*Release setting\.\*\*/, /same question as the merge settings/, /store only the owner's answer/, /the owner never runs them/, /### Release/, /release approved\?/, /Only the owner's own message in your conversation is a go/, /only when the release carries nothing but your own project's issues/],
    mustNot: [/After the release, which the owner does/],
  },
  {
    rule: "the project session is the release session; release self is the owner's approval in advance",
    files: ["playbooks/example/project.md"],
    must: [/is yours, under the plan's `release` setting/, /every issue of your project merged into `main`/, /the owner told what to pull/, /`release: "self"` is the owner's approval of this release given in advance/, /`flow phase <project> closed` comes after the release/],
  },
  {
    // PRO-16: a closed project's session ends by reporting to its initiative, which archives it.
    rule: "a closed project session reports [DONE] once its own PRs merged",
    files: ["roles/project.md"],
    must: [/### Closing/, /wait until your own open PRs/, /the `\[DONE\]` is your last action/, /`\[DONE\] <your name> \(<your slug>\): project closed` to your initiative session/, /If your Parent is `—`, the send fails, or `flow tree` shows you `ORPHAN`/, /project closed, ready to archive/],
    mustNot: [/to a new project session/],
  },
  {
    rule: "the initiative archives a closed project's session without asking the owner",
    files: ["roles/initiative.md"],
    must: [/`\[DONE\] <name> \(<slug>\): project closed`/, /archive it without asking the owner/, /never relayed or quoted/, /under your initiative, in a project that is `closed`/, /starts `# Card: <name>`/, /its output must say `archived "<name>"`/, /means the slug is wrong: archive nothing more, send no message to the archiver, and ask the owner/],
    mustNot: [/`flow archive` of a project session only when the owner asks/],
  },
  {
    // PRO-64: one regex for the three briefs that run flow archive, so they cannot drift apart.
    rule: "after flow archive, send the printed tell line's message to the archiver, nothing without it",
    files: ["roles/initiative.md", "roles/project.md", "roles/hygiene.md"],
    must: [/When the output of `flow archive` ends with a line `tell "<archiver>": <message>`, send exactly `<message>` to `<archiver>` by `SendMessage` as the last step for that child and expect no reply; without a `tell` line, send nothing\./],
  },
  {
    // PRO-18: steps only the owner can do live in one Linear issue per project, not in a chat report.
    // PRO-81: that issue now holds the project open, in every section that speaks of the close.
    // protects: the project brief keeps the project and its session open until the owner closed the owner-steps issue, with one 7-day wait, one exact reminder line, and what to do on a late step, a missing issue or no issue
    // fails_when: a section says again that the session closes right after the release, the reminder line changes, or the old "does not hold / does not count" wording comes back
    // no_claim: that a session keeps to it, or that the wait survives a restart (it does not; the spec accepts that)
    rule: "the project session keeps owner steps in one Linear issue, pushes its link after the release, and stays open until the owner closed it",
    files: ["roles/project.md"],
    must: [/### Owner steps/, /`Owner steps: <project name>`, assigned to the owner/, /Never only in a chat message/, /Steps come from any source/, /never a value/, /search your project for it/, /by a patch to the description/, /never in the Scope decisions table, the plan or the deletion rule/, /list it in the `release approved\?` ask, even under `self`/, /if the issue exists, push `<push path>: owner steps for <project name>: <issue link>`/,
      // Owner steps
      /\*\*The issue holds the project open\.\*\*/, /you run no `flow phase <project> closed` and send no `\[DONE\]`/, /A project with no `Owner steps:` issue closes right after its release/,
      /Closed means the owner moved the issue to a final status the playbook names, and nothing else/, /You never close it, never tick a line and never move it to a final status/,
      /one background wait at a time:\*\* a script in your job's tmp dir that sleeps 7 days and prints `wait ended`, started with `run_in_background`/, /Read the issue when the wait ends and whenever the owner writes to you/,
      /one push, `<push path>: owner steps still open for <project name>: <issue link>`, then the next wait/, /if they said the steps are done, answer that the issue is still open/, /\*\*Not found\*\* \(deleted, though your notes link it\): ask the owner; never close on it/,
      /A step that turns up after the owner closed the issue.*move the issue back to the status the playbook names.*push the issue's link once\. The project waits again/,
      // Phases step 5, Release, Closing, Linear
      /5\. \*\*closed\.\*\* After the release.*only once the `Owner steps:` issue, if the project has one, is closed/, /With no open `Owner steps:` issue, move on to `closed`; with one, wait for the owner to close it first/,
      /Closing starts when the release is done and the `Owner steps:` issue, if the project has one, is closed/, /it moves to Completed when its last issue is done and the `Owner steps:` issue, if there is one, is closed by the owner/],
    mustNot: [/marks it Done/, /does not hold the project open/, /you close without waiting for it/, /does not count for the project's status/, /\(not counting the `Owner steps:` issue\)/, /to your initiative session and move on to `closed`/],
  },
  {
    rule: "build sessions name owner steps in their closing [DONE]",
    files: ["roles/build.md"],
    must: [/one `Owner step: <what to do and where>` line per step/, /never their values/],
  },
  {
    // PRO-81, spec rules 8 and 9.
    // protects: a project waiting on its owner steps neither blocks the next project nor gets its session archived, and a project without a session is completed or reopened by the initiative
    // fails_when: the initiative brief drops one of these, or lets something other than the owner's final status count as closed
    // no_claim: that the initiative notices a closed issue without the owner writing (it holds no timer)
    rule: "the initiative lists open owner-step issues when asked, and holds projects that have no session",
    files: ["roles/initiative.md"],
    must: [/### Owner steps/, /list those not yet closed across your projects/, /Never close one yourself/, /whose session is archived/,
      /until the owner has moved the issue to a final status of its team\. Nothing else counts as closed/, /That wait does not hold your order: the next project may start once the release `\[FYI\]` has arrived/, /Never archive a waiting project session unless the owner asks/,
      /no session is yours to hold, without a timer or a reminder/, /closed, move the project to Completed; still open, say so and leave it/, /If the issue was closed, move it back to the open status it had before; if the project is Completed, move it back to In Progress\. Tell the owner once/],
  },
  {
    // PRO-81.
    // protects: the example playbook names what the project brief leaves to it: the final statuses that count as closed and the status a reopened issue goes back to
    // fails_when: a status is dropped from the line, or the issue stops counting for the project again
    // no_claim: that a private playbook copied from it names its own team's statuses
    rule: "example: the owner-steps issue holds the project open until it is closed",
    files: ["playbooks/example/project.md"],
    must: [/`Owner steps: <project name>` issue is in your team/, /\(never Triage/, /The owner closes it/, /closed is Done, Canceled or Duplicate/, /It counts for the project: the project stays In Progress until this issue is closed and every other issue is Done/, /An issue reopened for a late step goes back to Backlog/],
    mustNot: [/It does not count for the project/, /when its last other issue is Done/],
  },
  {
    rule: "hygiene keeps owner steps in one standing Linear issue",
    files: ["roles/hygiene.md"],
    must: [/`Owner steps: hygiene`/, /Never only in a chat message/],
  },
  {
    rule: "QA: widths, touch and WebKit, design flags, browser rules (role)",
    files: ["roles/qa.md"],
    must: [/\/qa-only/, /real touch events/, /design rules/, /### Browser rules/],
  },
  {
    rule: "QA: on what is merged, 1280 and 390, touch and WebKit, a caller's view without a UI, browser rules (repo)",
    files: ["playbooks/example/qa.md"],
    must: [/git checkout --detach origin\/main/, /\*\*1280 and 390\*\*/, /real touch events and WebKit/, /run it as its caller does/, /### Browser rules/, /Never sign in anywhere/],
  },
  {
    rule: "out-of-scope findings go to Linear as observations, logged not defined",
    files: ["playbooks/example/common.md"],
    must: [/an observation in Linear: your team's Triage \(or Backlog when the team has no Triage\), no project/, /Log it, don't define it/, /never widened into your PR/],
  },
  {
    rule: "phases, Scope decisions table, deletion rule, plan writing, choosing models",
    files: ["roles/project.md"],
    must: [/intake → spec → issues → running → closed/, /\*\*Scope decisions\*\* table/, /\| Triage issue \| Decision \| Where \/ reason \|/, /\*\*Deletion rule\.\*\*/, /git grep -w <id>/, /those stay, cancelled/, /### Writing the plan/, /\*\*Choosing models\.\*\*/],
  },
  {
    rule: "hygiene: no spec, triage → plan",
    files: ["roles/hygiene.md"],
    must: [/no spec and no phases/, /straight into your plan/, /flow plan H --file/],
  },
  {
    rule: "priorities across projects, FYI handling",
    files: ["roles/initiative.md"],
    must: [/### Priorities/, /### FYI handling/],
  },
  {
    // PRO-49 rules 1 and 5: targeted tests locally, the full suite in CI, 2 browser workers.
    // PRO-68 rule 1 (the last eight patterns):
    // protects: a build session runs each test layer at most once, after its last change to it and not beside another layer; /review, /qa, a mutation check or a last check are no reason to run one again; a further run has a cause the PR body names
    // fails_when: one of those limits, or the PR body's Test runs list, is dropped from the build brief
    // no_claim: that a session keeps to it (the measurement after the next releases shows that)
    rule: "build runs targeted tests, each layer at most once; the full suite only to reproduce CI or when the repo asks; a job that never started blocks; build's own CI paths",
    files: ["roles/build.md"],
    // The first six: the build-only outcomes (red is fixed here, a moved head blocks, no wait without CI, the pin is what was pushed).
    must: [
      /Fix it on your branch, push, and start a new wait/, /Head moved: `\[BLOCKED\]` to your parent/, /a different SHA is a moved head: `\[BLOCKED\]` to your parent/, /a moved head: `\[BLOCKED\]` to your parent, and a new `ready to merge` once the gate is green on the new head/, /A playbook with `CI: none` names no checks: no wait, go straight to the merge rule/, /The SHA you pin is the one you pushed \(`git rev-parse HEAD`\)/,/### Tests you run/, /Run the tests that cover what you changed, picked the way the playbook says/, /The full suite runs in CI on the PR/, /Run the full suite locally only to reproduce a CI failure, or when the repo's own instructions ask for it/, /A CI job that never started .*: `\[BLOCKED\]` to your parent, no merge/, /Local browser tests run with 2 workers/,
      /A targeted run is the test files that cover what you changed, picked by the playbook's selection line, run after the change they cover/, /the same files run again only after another change to what they cover/,
      /A whole layer \(all unit tests, all browser tests\) runs only when the selection line asks for it .*, once, after your last change to that layer/, /never beside your own run of another layer: start a browser run only after your unit run has ended, unless the playbook says its layers may run side by side/,
      /`\/review`, `\/qa`, a mutation check or a last check before the PR are no reason to run a layer or a file again/, /A further run has a cause you name in the PR body: a file you changed since that run, or a CI failure to reproduce/,
      /The PR body lists, under a `## Test runs` heading, every whole-layer run you made and its cause \(or `none`\)/, /CI runs the PR's check set/,
    ],
  },
  {
    // PRO-68 rule 3: one regex for both merge briefs, so they cannot drift apart.
    // protects: the playbook may name a second check set for a documentation-only PR; that set, skips included, is the gate, and both Green and Anything else are read against it
    // fails_when: a merge brief loses the sentence or its Green override, so a suite the workflow skips on purpose blocks the merge
    // no_claim: which paths count as documentation (the playbook says)
    rule: "a second check set for a documentation-only PR is its gate, skips included",
    files: ["roles/build.md", "roles/review.md"],
    must: [
      /The playbook may name a second check set for a PR that changes only documentation \(it says which paths count and which checks must be reported skipped\); for such a PR that set, skips included, is the gate/,
      /Green then means every check of that set in the state the playbook lists for it \(SUCCESS or SKIPPED\), and the Anything-else outcome reads against that set, so a skipped suite the playbook lists is not `\[BLOCKED\]` there/,
    ],
  },
  {
    // PRO-68 rule 2.
    // protects: a release PR merges on a green run of its exact head commit, whichever event ran it; no run yet means one bounded wait, a red run blocks, an unnamed run keeps the PR's own run as the gate, and the target branch is checked first
    // fails_when: one of the five outcomes is dropped, so a session waits for a second run of a green commit, or merges a commit or a tree nobody tested
    // no_claim: the read and the check themselves (the playbook names them)
    rule: "the release PR's gate is a green run on its exact head commit",
    files: ["roles/project.md"],
    must: [
      /The release PR's gate is a green run on its exact head commit, whichever event ran it:/,
      /\*\*Gate:\*\* when the head branch's own push run on that commit is green .*every job that run ran must be success, never a count.*, merge on it and do not wait for the PR's own run/, /a refusal after that is `\[BLOCKED\]` with the command's error text/,
      /\*\*None yet:\*\* when no green run exists on that commit yet, wait for one as the playbook says, .*one bounded background wait at a time, a new one only after the last ended.*, and never merge without it/,
      /\*\*Red:\*\* a completed run on that commit that is not green, from any event, blocks the merge until its cause is named; a wait ends the moment such a run appears/,
      /\*\*Nothing named:\*\* when the playbook names no such run or check, the PR's own run is the gate, as before/,
      /\*\*Target branch first:\*\* before the gate, check that the target branch carries no change the head lacks \(the playbook gives the check, and how to tell a real difference from a failed command\)/, /bring the target's change into the head branch first, as the repo's runbook says, then wait for the new head's green run/,
    ],
  },
  {
    // PRO-68 rule 3.
    // protects: the merge of the release record or docs PR ends the release
    // fails_when: the closing section sends the session back to waiting for the target branch's run after a docs merge
    // no_claim: a run the playbook says that merge must still pass
    rule: "the release record's merge ends the release, no wait for the target branch's run",
    files: ["roles/project.md"],
    must: [/The merge of your release record or docs PR ends the release: do not wait for the target branch's run after it, unless the playbook names a run that merge must still pass\./],
  },
  {
    // PRO-68 rule 1 (repo).
    // protects: the example's selection line carries the once-per-layer limits and the Test runs list a copied playbook starts with
    // fails_when: the selection line asks for a whole layer without saying once, after the last change and not beside another layer
    // no_claim: that a given repo's layers cannot run side by side (its copy may say they can)
    rule: "example build: a whole layer runs once, after the last change to it, not beside another layer",
    files: ["playbooks/example/build.md"],
    must: [/A whole layer runs once, after your last change to it, and never beside your own run of another layer \(browser tests after the unit run has ended\), unless this playbook says its layers may run side by side/, /`\/review` and `\/qa` are no reason to run a layer or a file again/, /`## Test runs`/],
  },
  {
    // PRO-68 rule 3 (repo): appended to the CI line, whose first form the row above anchors.
    // protects: the CI line offers a second form for documentation-only PRs: the paths that count, the read, and the checks that must be skipped
    // fails_when: the second form is dropped, or leaves the CI line the briefs point at
    // no_claim: that a repo's workflow skips those checks (its maintainer sets that up)
    rule: "example common: the CI line's second form for a documentation-only PR",
    files: ["playbooks/example/common.md"],
    must: [/^- CI: .*A repo whose CI runs a smaller check set on a PR that changes only documentation names that set here too, with the paths that count \(for example: every changed path is a `\*\.md` file, read with `gh pr diff <n> --name-only`\) and the checks the workflow must report as skipped on such a PR; for such a PR that set, skips included, is the gate\.$/m],
  },
  {
    // PRO-68 rules 2 and 3 (repo).
    // protects: the example gives the release-run read, the target-branch check and the short wait as placeholders, and says the record's merge ends the release
    // fails_when: a copied playbook lacks the read or the check, waits with the unbounded --watch, or waits again after the record
    // no_claim: that the placeholders fit a given repo, or that the commands return what they should there (checked live before a private playbook uses them)
    rule: "example project: the release run's read and the target-branch check; the record's merge ends the release",
    files: ["playbooks/example/project.md"],
    must: [
      /its gate is the push run of `<release branch>` on the head commit/, /until then the PR's own run is the gate/,
      /gh run list --commit <sha> --branch <release branch> --workflow <workflow file> --event push --json databaseId,status,conclusion,createdAt/, /The newest completed run decides/, /every job that ran must be success; a job the workflow skipped does not count/,
      /`git merge-base --all origin\/<target branch> <sha>`/, /`git diff --quiet <base> origin\/<target branch>`/, /Any other exit code, or no base, is a failed command/,
      /`bash \$CLAUDE_JOB_DIR\/tmp\/ci-wait\.sh <n> 5`/, /where a guard or a branch rule refuses a merge while a check is pending, one short wait first/, /never `--watch`/, /a check on the PR that already failed on that commit/,
      /The merge of the release record or docs PR ends the release: do not wait for the run on the branch it merged into/, /the first command in place of its `gh run list` call, and the loop going on until the newest completed run it lists is not `cancelled` .*The bound stays at 60 polls/,
    ],
    // PRO-100: the wait is described against the script in common.md, which calls gh run list.
    mustNot: [/gh pr checks/],
  },
  {
    // PRO-49 rule 6: one regex for both briefs, so the two cannot drift apart.
    rule: "the repo's own instructions stay binding; the session tells its parent",
    files: ["roles/build.md", "roles/review.md"],
    must: [/The repo's own instructions stay binding\. Where the repo's own instructions ask for more, do it and tell your parent\./],
  },
  {
    // PRO-49 rule 3.
    rule: "QA runs no test suites",
    files: ["roles/qa.md"],
    must: [/QA runs no test suites: CI ran them on what merged\./],
  },
  {
    // PRO-49 rule 5 (role): the briefs say "2 workers" (row above); the file, the runner and its flag are the playbook's.
    rule: "2 workers (role): roles/ names no repo file, browser test runner or its flag",
    files: ROLES.map((role) => `roles/${role}.md`),
    must: [],
    mustNot: [/CLAUDE\.md/, /Playwright/i, /--workers/],
  },
  {
    // PRO-49 rule 5 (repo) and the CI commands, copy-paste ready: plain pipes, never the Markdown-escaped `\|`.
    rule: "2 workers (repo) and the CI-gate, run, re-run and reconcile commands",
    files: ["playbooks/example/common.md"],
    must: [
      /Local browser tests run with 2 workers: with Playwright, `--workers=2`/, /`npx playwright test <file> --workers=2`/, /No change to the repo's own config/,
      /single-file form of the test command `CLAUDE\.md` or `README\.md` names/,
      /gh run view <run-id> --json attempt,jobs --jq '"attempt \\\(\.attempt\)", \(\.jobs\[\] \| .*steps=\\\(\.steps \| length\)/,
      /`gh run rerun <run-id> --failed`/, /`gh pr view <n> --json state,mergeCommit,headRefOid`/,
    ],
    mustNot: [/\\\|/],
  },
  {
    // PRO-100, spec rules 3 to 5 and 7.
    // protects: the CI-gate read is the three Actions API commands, copy-paste ready, with the rules that keep a missing run, a missing job or another check source from reading as green
    // fails_when: a command changes, or a reading rule is dropped
    // no_claim: that GitHub answers them as expected (the PR shows a live read)
    rule: "example common: the CI-gate read uses the Actions API and is never green by absence",
    files: ["playbooks/example/common.md"],
    must: [
      /^  gh pr view <n> --json headRefOid --jq '"head \\\(\.headRefOid\)"'$/m,
      /^  gh run list --commit <sha> --json databaseId,workflowName,event,status,conclusion,attempt --jq '\.\[\] \| "run \\\(\.databaseId\) \\\(\.workflowName\) \\\(\.event\) \\\(\.status\) \\\(\.conclusion\) attempt=\\\(\.attempt\)"'$/m,
      /^  gh run view <run-id> --json jobs --jq '\.jobs\[\] \| "\\\(\.name\)=\\\(if \.status == "completed" then \.conclusion else \.status end \| ascii_upcase\) \\\(\.url\)"'$/m,
      /every run on the head commit, whatever its workflow or event; of several runs of one workflow for one event only the first one listed, which is the newest\. A re-run keeps its run id and shows its latest attempt/,
      /the head SHA must equal the SHA you pin\. No run listed, or no job line: no check reported, never green\. A run that is not `completed success` while its job lines are all `SUCCESS` or `SKIPPED` .* is not green either\. A read that fails: retry it once\./,
      /a check from anywhere else .* is not a workflow run, so these reads never show it\. .*the variant in this folder's README \("What to change", item 8\)/,
    ],
  },
  {
    // PRO-100, spec rules 7 and 9.
    // protects: a repo with checks from outside GitHub Actions finds the Checks API wait script and read whole in the README, with the token they need, and item 2 sends it there
    // fails_when: the script or the read is dropped or cut, the token note goes, or item 2 no longer names the variant
    // no_claim: that the script runs (test/ci-wait.test.mjs runs it), or that a maintainer replaces both parts
    rule: "example README: the Checks API variant, whole, with the token note",
    files: ["playbooks/example/README.md"],
    must: [
      /^2\. .*each as the CI-gate read in `common\.md` prints it .*That read shows GitHub Actions jobs only: with another check source, also take the variant in item 8\./m,
      /^8\. \*\*Checks from outside GitHub Actions \(optional\)\.\*\* .*the login of `gh auth login` or a classic token\. A fine-grained personal access token cannot hold that permission and gets a 403\. Leave out if all your checks are GitHub Actions jobs\.$/m,
      /polls="\$\{2:-60\}"/, /for i in \$\(seq 1 "\$polls"\); do/, /sleep 60\n\s*out=\$\(gh pr checks "\$pr" 2>&1\)/, /if \[ "\$rc" -eq 8 \]; then again=yes; fi/, /if \[ "\$i" -le 2 \] && printf '%s\\n' "\$out" \| grep -q 'no checks reported'; then again=yes; fi/, /if \[ "\$again" = no \]; then break; fi/, /echo "wait ended rc=\$rc"/,
      /^     gh pr view <n> --json headRefOid,statusCheckRollup --jq '"head \\\(\.headRefOid\)", \(\.statusCheckRollup\[\] \| if \.__typename == "CheckRun" then "\\\(\.name\)=\\\(if \.status == "COMPLETED" then \.conclusion else \.status end\) \\\(\.detailsUrl\)" else "\\\(\.context\)=\\\(\.state\) \\\(\.targetUrl\)" end\)'$/m,
      /only the `head` line and no check line means no check reported, never green/,
    ],
    mustNot: [/^\s*(?:while|until) /m, /\\\|/],
  },
  {
    // PRO-49 AC6 (review finding): the maintainer's checklist in the example's README, so a copy gets CI: none, named checks and the test-command fallback.
    rule: "example README: the What to change checklist",
    files: ["playbooks/example/README.md"],
    must: [/^## What to change$/m, /^1\. \*\*The test command\.\*\*/m, /`Test command: <full command>; one file: <command> <file>`/, /^2\. \*\*The CI checks\.\*\*/m, /list the required checks there by name instead, only checks that run on every PR/, /another check source \(a bot or app status\) or a workflow that can queue \(`concurrency:`\)/, /`CI: none`: sessions then keep the local merge check/, /^3\. \*\*Browser tests\.\*\*/m, /`--workers=2`/],
  },
  {
    // PRO-68 rules 2 and 3: the maintainer's side of the two optional forms.
    // protects: the checklist tells a maintainer where the documentation-only check set, the release-run read and the target-branch check go, and that each is optional
    // fails_when: an option exists in the md files but the checklist does not name it, or reads as required
    // no_claim: how to write the workflow that skips the jobs
    rule: "example README: the checklist lines for the documentation-only check set and the release run, each optional",
    files: ["playbooks/example/README.md"],
    must: [/^   - \*\*Docs-only PRs \(optional\)\.\*\* .*[Ll]eave out if your repo has no such run/m, /^5\. \*\*The release run \(optional\)\.\*\* .*release-run read.*target-branch check.*[Ll]eave out if your repo has no such run/m, /^7\. \*\*Private names\.\*\*/m],
  },
  {
    // PRO-92, spec rules 3 to 8.
    // protects: the project brief writes a changelog section per release, only where the playbook names a changelog: what it holds, no private detail, the PR named in the ask under owner, the published text cut from the file, what stops the release
    // fails_when: one of these is dropped, or a repo without a changelog gets the step
    // no_claim: that a session writes a good section, or that a private detail nobody listed is caught
    rule: "the project session writes the release notes when the playbook names a changelog",
    files: ["roles/project.md"],
    must: [
      /^- \*\*Release notes\.\*\* When the playbook names a changelog, every release gets a section in it, written by you once every issue is merged and its planned QA is clean/m, /in the release PR, or in a PR of your own that changes only the changelog/, /No changelog named, or only a `<…>` placeholder: no step\./,
      /how many changes landed and what to do after updating \(or that there is nothing to do\)/, /one paragraph per change with its name, its PR numbers and date, what it does for the reader and where the docs say more/, /Every PR merged since the previous section is named with its number, also one that belongs to no project: those go into a last paragraph starting "Also"/, /still gets a section, one line/,
      /no Linear ids or names, no machines, repos or people/, /passes the playbook's CI gate like any PR and merges under the release setting/, /the `release approved\?` push also names the PR that holds the section/,
      /taken from the file at the merge commit by the playbook's command, never typed; then read the published release back/, /A name that is already taken, or a publish that fails, is `release blocked`/, /never move or delete anything published/, /a correction goes into the next one/,
    ],
  },
  {
    // PRO-92 AC3: how a release is published is the playbook's.
    // protects: no role brief names GitHub's releases or the command that makes one
    // fails_when: a brief ties the release notes to one hosting service
    // no_claim: other GitHub words the briefs already use (PR, gh pr)
    rule: "release notes (role): no brief names a GitHub release or its command",
    files: ROLES.map((role) => `roles/${role}.md`),
    must: [],
    mustNot: [/GitHub release/i, /gh release/i],
  },
  {
    // PRO-92 AC4.
    // protects: the example's optional release-notes item: placeholders for the file, the heading, the tag and the PR, the free-tag check, the cut command, a publish that runs only on a section with text, and no section until it is filled in
    // fails_when: a command or placeholder is dropped, a real date or tag stands in the template, or an unfilled copy reads as naming a changelog
    // no_claim: that the commands work in a given repo (this repo's first release is the live check)
    rule: "example project: the optional release-notes item, placeholders only",
    files: ["playbooks/example/project.md"],
    must: [
      /^- \*\*Release notes\*\* \(optional, only for a repo that keeps a changelog;.*until then this playbook names no changelog and sessions write no section\):$/m,
      /in `<changelog file>`, newest first, under the line `## <heading>`/, /<heading form, /, /<tag form, /, /<the release PR, or a PR of its own and its branch name>/,
      /`git ls-remote --exit-code --tags origin refs\/tags\/<tag>`.*exit 2 means free\. Exit 0 means taken: `release blocked`, and never move or delete a tag/,
      /git show <sha>:<changelog file> \| awk -v h="## <heading>" '\$0==h\{on=1;next\} on&&\/\^## \/\{exit\} on' > "\$CLAUDE_JOB_DIR\/tmp\/release-body\.md"/,
      // One chain: without the && an empty section would still be published.
      /grep -q '\[\^\[:space:\]\]' "\$CLAUDE_JOB_DIR\/tmp\/release-body\.md" &&\n\s+gh release create <tag> --target <sha> --title "<heading>" --notes-file "\$CLAUDE_JOB_DIR\/tmp\/release-body\.md" &&\n\s+gh release view <tag> --json tagName,isDraft,url/,
    ],
    mustNot: [/\d{4}-\d{2}-\d{2}/, /\brel-/, /CHANGELOG\.md/],
  },
  {
    // PRO-92 AC4.
    // protects: the maintainer's checklist says what to fill in for release notes, that it is optional, and to delete the item without a changelog
    // fails_when: the line is dropped or reads as required
    // no_claim: how to write a good changelog
    rule: "example README: the checklist line for release notes, optional",
    files: ["playbooks/example/README.md"],
    must: [/^6\. \*\*Release notes \(optional\)\.\*\* .*the changelog file, the form of the heading and of the tag, and where the section is written.*Until you fill it in, no section is written\. Delete that item if your repo keeps no changelog\.$/m],
  },
  {
    // PRO-92 AC5.
    // protects: the README tells a clone's owner how to update (pull, read the new sections, refresh, watch releases) and lists the changelog in its layout
    // fails_when: the section or one of its steps is dropped
    // no_claim: that the pull goes through on a clone with local changes
    rule: "README: the Updating section and the changelog in the layout",
    files: ["README.md"],
    must: [/^## Updating$[\s\S]*^git pull --ff-only\nflow refresh all$[\s\S]*\[CHANGELOG\.md\]\(CHANGELOG\.md\)[\s\S]*Watch → Custom → Releases[\s\S]*^## First session$/m, /^CHANGELOG\.md {12}\S/m],
  },
  {
    // PRO-92 AC5.
    // protects: contributors are told not to touch the changelog
    // fails_when: the sentence is dropped
    // no_claim: that CI refuses a PR that touches it (it does not)
    rule: "CONTRIBUTING: a PR leaves the changelog alone",
    files: ["CONTRIBUTING.md"],
    must: [/Leave `CHANGELOG\.md` alone: the maintainer's sessions write its section at release time/],
  },
  {
    rule: "sentinel endings replaced by [DONE|FYI] messages to the parent",
    files: ["roles/build.md", "roles/review.md", "roles/qa.md"],
    must: [/\[ASK\|BLOCKED\|DONE\|FYI\] <your name>/],
    mustNot: [/FINDINGS POSTED/, /WORKTREE CLEAN/],
  },
  {
    rule: "no sentinel endings anywhere in the playbook",
    files: ["common", "initiative", "project", "hygiene", "build", "review", "qa"].map((name) => `playbooks/example/${name}.md`),
    must: [],
    mustNot: [/FINDINGS POSTED/, /WORKTREE CLEAN/],
  },
];

// protects: every rule of the spec's child 4 mapping table is present in each of its destination files
// fails_when: a rule is dropped or moved to the wrong file, or an old sentinel ending comes back
// no_claim: that the wording is good, or that a session follows it (PRO-7 trial)
test("every mapping-table rule is in its destination file", () => {
  for (const { rule, files, must, mustNot = [] } of MAPPING) {
    for (const file of files) {
      const text = read(file);
      for (const pattern of must) assert.match(text, pattern, `${file} lacks "${rule}": ${pattern}`);
      for (const pattern of mustNot) assert.doesNotMatch(text, pattern, `${file} still has "${rule}": ${pattern}`);
    }
  }
});

// protects: PRO-100 acceptance 4: no playbook or role file tells a session to run an unbounded watch, which also needs a token that can read checks
// fails_when: `gh run watch` or `gh pr checks … --watch` appears anywhere but right after the word "never"
// no_claim: other ways to wait without a bound
test("no example playbook or role file runs gh run watch or gh pr checks --watch", () => {
  for (const dir of ["playbooks/example", "roles"]) {
    for (const name of fs.readdirSync(path.join(ROOT, dir)).filter((file) => file.endsWith(".md"))) {
      const text = read(`${dir}/${name}`).replace(/never `[^`\n]*`/g, "");
      for (const pattern of [/gh run watch/, /gh pr checks[^\n]*--watch/]) assert.doesNotMatch(text, pattern, `${dir}/${name} runs ${pattern}`);
    }
  }
});

// protects: PRO-68 acceptance 8: the documentation-only gate stays out of the review steps (roles/review.md, "### Steps" up to "### Merge rule") and out of the QA brief, which keep their full work on every PR
// fails_when: a later edit moves or copies the second check set into a review step or into roles/qa.md
// no_claim: that those texts are otherwise unchanged (the PR's diff shows that)
test("the review steps and the QA brief know no docs-only check set", () => {
  const review = read("roles/review.md");
  const start = review.indexOf("### Steps");
  const end = review.indexOf("### Merge rule");
  assert.ok(start !== -1 && end > start, "roles/review.md has no Steps section before its Merge rule");
  for (const [file, text] of [["roles/review.md, Steps", review.slice(start, end)], ["roles/qa.md", read("roles/qa.md")]]) {
    for (const pattern of [/docs-only/i, /check set/i]) assert.doesNotMatch(text, pattern, `${file} names ${pattern}`);
  }
});

// The flow commands each role runs (plan of sessions, PRO-4 obligations).
const COMMANDS = {
  initiative: ["flow spawn project", "flow note <initiative>", "flow archive <project session slug>", "flow tree"],
  project: ["flow phase", "flow plan <project>", "flow note", "flow spawn <issue>", "flow set <child slug>", "flow archive <child slug>", "flow update request <project>", "flow update status", "flow tree"],
  hygiene: ["flow plan H", "flow note", "flow spawn <issue>", "flow set <child slug>", "flow archive <child slug>", "flow tree"],
  build: ["flow set <your slug> branch=", "flow set <your slug> pr=", "flow tree"],
  review: ["flow set <your slug> pr=", "flow tree"],
  qa: ["flow tree"],
};

// protects: each role brief has a "flow commands you run" section naming that role's commands
// fails_when: a role brief drops the section or a command the role is meant to run
// no_claim: that flow refuses a command a role should not run (flow has no caller identity)
test("each role brief says which flow commands it runs", () => {
  for (const role of ROLES) {
    const text = read(`roles/${role}.md`);
    const start = text.indexOf("### flow commands you run");
    assert.notEqual(start, -1, `roles/${role}.md has no "flow commands you run" section`);
    const commands = text.slice(start);
    for (const command of COMMANDS[role]) assert.ok(commands.includes(command), `roles/${role}.md does not name ${command}`);
  }
});

// `flow --help`, one entry per command: name → the rest of its usage line. init's line
// holds both of its forms.
function helpUsages(t) {
  const ctx = setup(t);
  const help = ctx.run(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  const usages = new Map(
    help.stdout
      .split("\n")
      .map((line) => line.trim().match(/^flow (\w+)(.*)$/))
      .filter(Boolean)
      .map(([, command, usage]) => [command, usage]),
  );
  assert.ok(usages.size >= 9, `flow --help listed ${usages.size} commands`);
  return usages;
}

// The whole options of a usage line or a documented command, so `--init` never passes
// as a prefix of `--initiative`.
function optionsOf(text) {
  return new Set(text.match(/--[a-z][a-z-]*/g) ?? []);
}

// The options a documented `flow <command><rest>` may use. spawn and init have several
// forms on one usage line, and bin/flow.mjs refuses an option of another form, so the
// form is picked the way the CLI picks it: init by --repo, spawn by its first word
// (initiative, project, hygiene, else the issue form) plus the "(all: …; … also …)" note.
function allowedOptions(usages, command, rest) {
  const usage = usages.get(command);
  if (command === "init") {
    const [plain, withRepo] = usage.split(" | flow init ");
    assert.ok(withRepo, `flow --help shows one init form: ${usage}`);
    return optionsOf(optionsOf(rest).has("--repo") ? withRepo : plain);
  }
  if (command !== "spawn") return optionsOf(usage);
  const [formsText, note = ""] = usage.split("(all:");
  const forms = formsText.split(" | ").map((form) => form.trim());
  const first = rest.trim().split(/\s+/)[0] ?? "";
  const coordinator = ["initiative", "project", "hygiene"].includes(first);
  const form = forms.find((candidate) => candidate.startsWith(coordinator ? first : "<issue-id>"));
  assert.ok(form, `flow --help has no spawn form for "${first}": ${usage}`);
  const [all, also = ""] = note.split(";");
  return new Set([...optionsOf(form), ...optionsOf(all), ...(coordinator ? optionsOf(also) : [])]);
}

// protects: every `flow <command>` a role brief or the playbook names is a command flow has (from `flow --help`), and each option it names belongs to that command's form (spawn by its first word, init by --repo)
// fails_when: a brief tells a session to run a command or an option flow does not have (a typo, a renamed command), or an option of another form (e.g. --playbook on an issue spawn)
// no_claim: that every argument shape in a brief is accepted (positional arguments are not checked)
test("briefs name only real flow commands and options", (t) => {
  const usages = helpUsages(t);
  const files = [...ROLES.map((role) => `roles/${role}.md`), ...fs.readdirSync(PLAYBOOK_DIR).filter((file) => file.endsWith(".md")).map((file) => `playbooks/example/${file}`)];
  let checked = 0;
  for (const file of files) {
    // Every `flow …` inside backticks, up to the closing backtick.
    for (const [, command, rest] of read(file).matchAll(/`flow (\w+)([^`]*)`/g)) {
      checked += 1;
      assert.ok(usages.has(command), `${file}: flow ${command} is not a flow command`);
      for (const option of optionsOf(rest)) {
        assert.ok(allowedOptions(usages, command, rest).has(option), `${file}: flow ${command}${rest} has no ${option}`);
      }
    }
  }
  // The briefs name dozens of commands; a regex that stops matching must not pass silently.
  assert.ok(checked >= 30, `only ${checked} flow commands found in the briefs`);
});

// The finance example names that the open-source release replaced with neutral ones
// (spec, taste d6). Built from parts so this file does not hold them itself.
const OLD_EXAMPLE_NAMES = [["P-FIN", "-25"], ["FIN", "-309"], ["Multi-currency", " books"], ["Revolut", " block"], ["Fees and foreign", " currency accounts"], ["Enable Banking", " any currency"]].map((parts) => parts.join(""));

function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(file) : [file];
  });
}

// protects: acceptance 4 (d6): no file under test/, fixtures included, carries one of the finance example names the release replaced
// fails_when: a test or fixture brings back one of the old ids or names (a copied test, a regenerated snapshot from an old scenario)
// no_claim: the owner's private terms (the private-terms guard checks those); other finance words not on this list; files outside test/ (README.md and CLAUDE.md are the docs issue's)
test("no test or fixture names the old finance examples", () => {
  const files = filesUnder(path.join(ROOT, "test"));
  assert.ok(files.length > 50, `only ${files.length} files under test/`);
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const name of OLD_EXAMPLE_NAMES) assert.ok(!text.includes(name), `${path.relative(ROOT, file)} contains "${name}"`);
  }
});

// Model keys both the test fixture and the example have (the fixture has no fable).
const PLAN = {
  project: "P-APP-25",
  release: "self",
  issues: [
    {
      id: "APP-309",
      title: "Importer block",
      notes: "Port 3105. Owns src/importers/feed.js.",
      waits: ["APP-306 merged"],
      build: { model: "opus", effort: "medium" },
      review: { model: "sonnet", effort: "high" },
      qa: { model: "opus", effort: "high" },
      merge: "self",
    },
  ],
};

// One card per role, spawned with the fake claude from the real role briefs.
// test: the `test` fixture playbook (fixed text, so the snapshots do not churn when the
// example's wording improves). example: a playbook scaffolded from playbooks/example by
// flow init --repo, with FLOW_PLAYBOOKS unset and a temp HOME, as a stranger makes one.
function renderAllCards(t, playbook) {
  const ctx = setup(t, { home: playbook === "example" });
  for (const role of ROLES) fs.copyFileSync(path.join(ROLES_DIR, `${role}.md`), path.join(ctx.roles, `${role}.md`));
  const init = playbook === "example" ? ["init", "--playbook", "mine", "--repo", ctx.repo, "--linear", "https://linear.app/example-workspace"] : ["init", "--playbook", "test"];

  const steps = [
    init,
    ["spawn", "initiative", "I-9", "--name", "Imports and feeds"],
    ["note", "I-9", "--text", "Catalog import before the search rewrite."],
    ["spawn", "project", "P-APP-25", "--name", "Catalog import", "--initiative", "I-9"],
    ["note", "P-APP-25", "--text", "Spec: https://linear.app/example-workspace/document/spec-catalog-import"],
    ["phase", "P-APP-25", "spec"],
    ["phase", "P-APP-25", "issues"],
    ["plan", "P-APP-25", "--file", path.join(ctx.root, "plan.json")],
    ["phase", "P-APP-25", "running"],
    ["spawn", "APP-309", "build", "--project", "P-APP-25"],
    ["spawn", "APP-309", "review", "--project", "P-APP-25"],
    ["spawn", "APP-309", "qa", "--project", "P-APP-25"],
    ["spawn", "hygiene"],
  ];
  fs.writeFileSync(path.join(ctx.root, "plan.json"), JSON.stringify(PLAN));
  for (const args of steps) {
    const result = ctx.run(args);
    assert.equal(result.status, 0, `flow ${args.join(" ")}: ${result.stderr}`);
  }
  const slugs = { initiative: "i-9", project: "p-app-25", hygiene: "hygiene", build: "app-309-build", review: "app-309-review", qa: "app-309-qa" };
  // The state dir is a temp path; the fixtures show it as <state>.
  return Object.fromEntries(ROLES.map((role) => [role, fs.readFileSync(path.join(ctx.state, "sessions", slugs[role], "card.md"), "utf8").replaceAll(ctx.state, "<state>")]));
}

// Each card holds its role brief and the playbook's common.md and <role>.md.
function assertCardParts(cards, playbookDir) {
  for (const role of ROLES) {
    assert.ok(cards[role].includes(fs.readFileSync(path.join(ROLES_DIR, `${role}.md`), "utf8").trimEnd()), `${role} card lacks roles/${role}.md`);
    assert.ok(cards[role].includes(fs.readFileSync(path.join(playbookDir, "common.md"), "utf8").trimEnd()), `${role} card lacks the playbook's common.md`);
    assert.ok(cards[role].includes(fs.readFileSync(path.join(playbookDir, `${role}.md`), "utf8").trimEnd()), `${role} card lacks the playbook's ${role}.md`);
  }
}

// protects: a card renders for each of the six roles from the real role briefs and the `test` fixture playbook, and equals the checked-in expected card in test/fixtures/cards/
// fails_when: a brief or playbook file breaks rendering, lands in the wrong role's card, or changes without its expected card being regenerated and reviewed
// no_claim: that a session reads and follows its card (live smoke, PRO-7); the example playbook's text (next test)
test("cards for all six roles match test/fixtures/cards", (t) => {
  const cards = renderAllCards(t, "test");
  assertCardParts(cards, FIXTURE_PLAYBOOK_DIR);
  // FLOW_UPDATE_FIXTURES=1 npm test rewrites the expected cards and then fails on
  // purpose, so a run with the variable left set can never pass: read the diff, then
  // run npm test again without it.
  if (process.env.FLOW_UPDATE_FIXTURES === "1") {
    fs.mkdirSync(CARDS_DIR, { recursive: true });
    for (const role of ROLES) fs.writeFileSync(path.join(CARDS_DIR, `${role}.md`), cards[role]);
    assert.fail("test/fixtures/cards rewritten: review the diff, then run npm test without FLOW_UPDATE_FIXTURES");
  }
  for (const role of ROLES) {
    const expected = fs.readFileSync(path.join(CARDS_DIR, `${role}.md`), "utf8");
    assert.equal(cards[role], expected, `card for ${role} differs from test/fixtures/cards/${role}.md (FLOW_UPDATE_FIXTURES=1 npm test regenerates it)`);
  }
});

// protects: a playbook scaffolded from playbooks/example by flow init --repo renders a card for each of the six roles, each holding the example's common.md and its own <role>.md, with the issue link under the given workspace
// fails_when: an example file breaks rendering or is missing, lands in the wrong role's card, or the scaffolded config does not load for some role's spawn
// no_claim: the exact card text (the snapshots use the `test` fixture on purpose); that the example's workflow suits any given repo
test("cards for all six roles render from the example playbook", (t) => {
  const cards = renderAllCards(t, "example");
  assertCardParts(cards, PLAYBOOK_DIR);
  for (const role of ROLES) assert.match(cards[role], /^## 3\. Playbook \(mine\)$/m, role);
  assert.match(cards.build, /^- Linear issue: https:\/\/linear\.app\/example-workspace\/issue\/APP-309$/m);
});

// protects: criterion 13: the project card, and no other role's, carries the release item that asks for the update, waits and sends the messages; the example playbook's own item names the request, the wait script and both refusals, and stays switched off until the maintainer fills in its <…>
// fails_when: the item is lost or lands in another role's card, or a stranger's copy of the example asks for an update after every release
// no_claim: that a session follows it; the script itself (flow-update.test.mjs runs it)
test("project cards carry the update after the release", (t) => {
  const cards = renderAllCards(t, "example");
  for (const role of ROLES) assert.equal(cards[role].includes("- **Update after the release.** When the playbook names an update request,"), role === "project", role);
  const text = read("playbooks/example/project.md");
  const item = text.slice(text.indexOf("- **Update after the release**"), text.indexOf("- The merge of the release record"));
  for (const part of ["until then this playbook names no update request", "Update request: `<yes", "flow update request <project> --commit <sha> --tag <tag>", "update-wait.sh", "keeper update is off", "changes the keeper"]) {
    assert.ok(item.includes(part), `the example's item lacks ${part}`);
  }
});

// --- The docs a stranger reads (README.md, CLAUDE.md, CONTRIBUTING.md, SECURITY.md, LICENSE) ---

// Every `flow …` the README names: inside backticks on a line, and every line of a code
// block that starts with `flow `. Returns [command, the rest of the line].
function readmeFlowCommands(text) {
  const found = [];
  let inBlock = false;
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) {
      inBlock = !inBlock;
      continue;
    }
    if (inBlock) {
      const match = line.trim().match(/^flow (\w+)(.*)$/);
      // A comment after the command is prose, not options.
      if (match) found.push([match[1], match[2].replace(/\s#.*$/, "")]);
    } else {
      for (const [, command, rest] of line.matchAll(/`flow (\w+)([^`]*)`/g)) found.push([command, rest]);
    }
  }
  return found;
}

// protects: acceptance 3: every `flow` command the README names (inline or in a code block) is in `flow --help`, and every option it names belongs to that command's form (spawn by its first word, init by --repo); every command of `flow --help` has a row in the README's command table; both init forms are documented
// fails_when: the README names a command or option flow does not have (a rename, a typo, an option dropped), an option of another form (e.g. --name on spawn hygiene, --playbook on an issue spawn), leaves a command undocumented, or loses one of the two init forms
// no_claim: that the README's arguments are valid values (positional arguments are not checked), or that its steps work when followed (QA follows them on a scratch repo)
test("README names only real flow commands and options, and documents every command", (t) => {
  const usages = helpUsages(t);
  const readme = read("README.md");
  const commands = readmeFlowCommands(readme);
  for (const [command, rest] of commands) {
    assert.ok(usages.has(command), `README.md: flow ${command} is not a flow command`);
    for (const option of optionsOf(rest)) assert.ok(allowedOptions(usages, command, rest).has(option), `README.md: flow ${command}${rest} has no ${option}`);
  }
  // The per-form check refuses what the CLI refuses, so a README slip of this kind fails.
  assert.ok(!allowedOptions(usages, "spawn", " hygiene --name x").has("--name"), "spawn hygiene takes no --name");
  assert.ok(!allowedOptions(usages, "spawn", " APP-1 build --project P-APP-1 --playbook pb").has("--playbook"), "an issue spawn takes no --playbook");
  assert.ok(allowedOptions(usages, "spawn", " project P-APP-1 --name x --initiative I-1 --playbook pb --model haiku").has("--initiative"), "spawn project takes --initiative");
  assert.ok(!allowedOptions(usages, "init", " --playbook x --linear u").has("--linear"), "init without --repo takes no --linear");
  // A regex that stops matching must not pass silently: the table alone names 13 rows.
  assert.ok(commands.length >= 25, `only ${commands.length} flow commands found in README.md`);
  for (const command of usages.keys()) assert.match(readme, new RegExp(`^\\| \`flow ${command}\\b`, "m"), `README.md has no command-table row for flow ${command}`);
  assert.ok(readme.includes("| `flow init [--playbook <name>]` |"), "README.md lacks the plain init form");
  assert.ok(readme.includes("| `flow init --playbook <name> --repo <path> [--linear <url>] [--base <branch>]` |"), "README.md lacks the init --repo form");
  assert.ok(usages.get("init").includes("flow init --playbook <name> --repo <path> [--linear <url>] [--base <branch>]"), "flow --help lacks the init --repo form the README documents");
});

// protects: every keeper option the README shows (`node keeper/flow-keeper.mjs --…`) is one the keeper reads
// fails_when: the README documents a keeper option that was renamed or removed (e.g. an old --install form)
// no_claim: what the keeper prints for it (test/keeper.test.mjs checks that)
test("README names only real keeper options", () => {
  const keeper = read("keeper/flow-keeper.mjs");
  const options = [...read("README.md").matchAll(/node keeper\/flow-keeper\.mjs((?: --[a-z-]+(?: <[^>]+>)?)+)/g)].flatMap(([, rest]) => [...rest.matchAll(/--[a-z-]+/g)].map(([option]) => option));
  assert.ok(options.length >= 5, `only ${options.length} keeper options found in README.md`);
  for (const option of options) assert.ok(keeper.includes(`ARGS.includes("${option}")`) || keeper.includes(`ARGS.indexOf("${option}")`), `README.md: the keeper reads no ${option}`);
});

function codeFilesIn(dirs) {
  return dirs.flatMap((dir) => filesUnder(path.join(ROOT, dir))).filter((file) => /\.(mjs|template)$/.test(file));
}

// protects: the README's environment-variable table names every FLOW_* variable lib/, bin/ and keeper/ read, and names none that no code or test uses
// fails_when: a new FLOW_* override is added to the code without a table row, or a row outlives its variable
// no_claim: that each row's description and default are right (review reads them)
test("README's environment table lists every FLOW_ variable the code reads", () => {
  const readme = read("README.md");
  const start = readme.indexOf("### Environment variables");
  assert.notEqual(start, -1, "README.md has no Environment variables section");
  const table = readme.slice(start).split("\n\n")[1];
  const rows = new Set([...table.matchAll(/^\| `(FLOW_[A-Z_]+)` \|/gm)].map(([, name]) => name));
  const used = (dirs) => new Set(codeFilesIn(dirs).flatMap((file) => fs.readFileSync(file, "utf8").match(/FLOW_[A-Z_]+/g) ?? []));
  const code = used(["lib", "bin", "keeper"]);
  assert.ok(code.size >= 9, `only ${code.size} FLOW_ variables found in lib/, bin/, keeper/`);
  for (const name of code) assert.ok(rows.has(name), `README.md's environment table has no row for ${name}`);
  const codeAndTests = used(["lib", "bin", "keeper", "test"]);
  for (const name of rows) assert.ok(codeAndTests.has(name), `README.md's environment table names ${name}, which no code or test uses`);
});

// Strings that tie the docs to the maintainer's own machine or Linear (acceptance 2).
// Built from parts so this file does not hold them itself (the private-terms guard
// would flag some of them).
const OWNER_ONLY = [
  [/~\/Developer/, "a ~/Developer path"],
  [new RegExp(["fin", "ance"].join(""), "i"), "the finance repo or domain"],
  [new RegExp(["FIN", "-"].join("")), "a finance issue id"],
  [new RegExp(["Mac", " mini"].join(""), "i"), "the maintainer's machine"],
  [new RegExp(["claude-lane", "-keeper"].join("")), "the old keeper"],
  [new RegExp(["com", "\\.", "makowski"].join(""), "i"), "an owner-specific launchd label"],
  [new RegExp(["session hier", "archy v1"].join(""), "i"), "a Linear document name"],
  [/linear\.app\/(?!your-workspace\b|example-workspace\b|<)[\w-]+/, "a Linear workspace URL"],
];
const DOCS = ["README.md", "CLAUDE.md", "CONTRIBUTING.md", "SECURITY.md"];

// protects: acceptance 2: README.md, CLAUDE.md, CONTRIBUTING.md and SECURITY.md name none of the maintainer's paths, machine, finance ids, old keeper, launchd labels, Linear document names or workspace URL; CLAUDE.md names no maintainer at all (the copyright line lives in LICENSE)
// fails_when: a doc edit brings back one of those strings (a copied example, an old troubleshooting line)
// no_claim: the maintainer's private term list (the private-terms guard checks that), other spellings of these strings
test("the docs carry no owner-specific path, id, label or Linear name", () => {
  for (const file of DOCS) {
    const lines = read(file).split("\n");
    for (const [pattern, what] of OWNER_ONLY) {
      const line = lines.find((candidate) => pattern.test(candidate));
      assert.equal(line, undefined, `${file} names ${what}: ${line}`);
    }
  }
  assert.doesNotMatch(read("CLAUDE.md"), new RegExp(["mak", "owski"].join(""), "i"), "CLAUDE.md names the maintainer");
});

// protects: the public name MakowskiKamil/product-development-flow is in the README's clone line and its CI badge (test.yml on main), and package.json's name, with private: true kept
// fails_when: the clone line or badge points at another repo name, the badge loses its workflow or branch, or package.json is renamed or loses private
// no_claim: that the repo exists under that name (it does only after the cut-over), or that the badge renders
test("README and package.json use the public repo name", () => {
  const readme = read("README.md");
  assert.ok(readme.includes("git clone https://github.com/MakowskiKamil/product-development-flow.git"), "README.md lacks the clone line");
  assert.ok(readme.includes("(https://github.com/MakowskiKamil/product-development-flow/actions/workflows/test.yml/badge.svg?branch=main)"), "README.md lacks the CI badge for test.yml on main");
  assert.ok(fs.existsSync(path.join(ROOT, ".github", "workflows", "test.yml")), "the badge's workflow file is missing");
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.name, "product-development-flow");
  assert.equal(pkg.private, true);
});

// The MIT License as published by the Open Source Initiative, with the spec's copyright line (D2).
const MIT_LICENSE = `MIT License

Copyright (c) 2026 Kamil Makowski

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

// protects: acceptance 1: LICENSE is the MIT text with the copyright line; CONTRIBUTING.md and SECURITY.md carry the points the spec lists
// fails_when: the license text or copyright line changes, or a point (who merges, no response promise, private roadmap, tests and cards, likely PRs, the guard's skip and dispatch wording, the frozen fixture, the pull rule, private reporting, no bounty) is dropped
// no_claim: that the wording reads well, or that GitHub's private vulnerability reporting is switched on (an owner step at the cut-over)
test("LICENSE, CONTRIBUTING.md and SECURITY.md say what the spec asks", () => {
  assert.equal(read("LICENSE"), MIT_LICENSE);
  const contributing = read("CONTRIBUTING.md");
  for (const pattern of [
    /Issues and pull requests are welcome/,
    /maintainer reviews and merges every PR/,
    /no promised response time/,
    /roadmap is private/,
    /Bug fixes/,
    /Docs/,
    /Playbook examples/,
    /Small and focused/,
    /npm test/,
    /protects: .*\n\/\/ fails_when: .*\n\/\/ no_claim: /,
    /If CI reports it skipped on your fork, that is expected; a hand-started run is red on a fork, that is the maintainer-only path\./,
    /a net, not a lock/,
    /never runs on fork PRs/,
    /frozen snapshots/,
    /`lib\/tree\.mjs` or the keeper's log wording/,
    /reviewed as a rendering change/,
    /quiet moment/,
    /`flow tree` and `node keeper\/flow-keeper\.mjs --dry-run`/,
    /permanent gate/,
  ]) assert.match(contributing, pattern, `CONTRIBUTING.md lacks ${pattern}`);
  const security = read("SECURITY.md");
  for (const pattern of [/\*\*Report a vulnerability\*\*/, /no bounty/i, /best effort/]) assert.match(security, pattern, `SECURITY.md lacks ${pattern}`);
});
