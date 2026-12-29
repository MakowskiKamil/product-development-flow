This repo's workflow: GitHub pull requests into `main`, specs and issues in Linear. The repo path, the Linear workspace and the base branch are in this playbook's `config.json`. The commands below say `main`; if `baseBranch` in `config.json` names another branch, read that branch wherever they say `main`.

### Read first
`CLAUDE.md` (and `README.md`) in the repo, then the project's spec (section 6 of your card), then your Linear issue. `CLAUDE.md` is binding on every session; where this playbook and `CLAUDE.md` differ, `CLAUDE.md` wins and you say so to your parent (a coordinator: to the owner).

### Setup (issue sessions)
1. Your worktree was created by `claude --bg -w`. First: `git fetch origin main`.
   - **build:** `git checkout -B <the issue's Linear git branch name> origin/main` (Linear's "copy git branch name"). Always branch from today's `origin/main`. A follow-up PR for QA findings gets a new branch the same way, with a suffix (`…-qa-fixes`).
   - **review:** check out the PR head detached (the review playbook gives the commands); never the branch by name, which the build session's worktree holds.
   - **qa:** `git checkout --detach origin/main` when you need the code at all.
2. Never touch the main checkout (the `repo` folder in `config.json`), another session's worktree or branch, or anything outside your worktree that `CLAUDE.md` does not name.
3. Install the repo's dependencies in your worktree the way `CLAUDE.md` or `README.md` says, if they are missing.

### Merging
- `merge: "self"` in your plan entry is the owner's approval of that PR given in advance. `merge: "owner"` means you merge only after `go`.
- Two terms. The **CI gate** is the CI checks named on the `CI:` line below, read on the PR head. The **local merge check** is the merge-check test command below, run in a clean checkout of the PR head commit. Where checks are named, green CI on the pinned head commit replaces the local merge check.
- CI: every check GitHub reports on the PR. A repo whose CI skips jobs by design lists its required checks here by name instead (only checks that run on every PR). A repo without CI writes `CI: none` here and keeps the local merge check. A repo whose CI starts some jobs only after others finish (`needs:`) or runs several workflows also names its required checks, and so does a repo with any other check source (a bot or app status) or a workflow that can queue (`concurrency:`): a check GitHub has not created yet is not reported, so "every check reported" could read green on a fast check alone. A repo whose CI runs a smaller check set on a PR that changes only documentation names that set here too, with the paths that count (for example: every changed path is a `*.md` file, read with `gh pr diff <n> --name-only`) and the checks the workflow must report as skipped on such a PR; for such a PR that set, skips included, is the gate.
- Merge-check test command (the merge rule's "test command"; it runs only where the merge rule says, under `CI: none` or when the owner authorizes it for one named PR): the test command `CLAUDE.md` or `README.md` names, exit 0, in a clean checkout of the PR head commit. A passing count with a non-zero exit is red.
- The gate's three outcomes (green, red, anything else) and the `[BLOCKED]` line are in your role brief (build: "CI gate"; review: "Merge rule"). The commands for them are below.
- Merge command: `gh pr merge <n> --merge --match-head-commit <sha>`. Never force-push, never push to `main`.

### The CI wait and the CI reads
- CI success never wakes you on its own; failures do. One CI wait at a time: start **one** background wait after you open the PR, and a new one only after the earlier one ended, for a new head or a re-run on the same head. Don't check CI yourself in a loop.
- The wait is a poll loop over the workflow runs on the PR's head commit: one poll every 60 seconds, at most 60 polls, going on while a run is not completed and, in the first two polls, while GitHub lists no run yet. Save it once in your job's tmp dir as `$CLAUDE_JOB_DIR/tmp/ci-wait.sh` and start it with `bash $CLAUDE_JOB_DIR/tmp/ci-wait.sh <n>` (with `run_in_background`). Worktree guards refuse an inline loop, and a timeout signal does not stop `gh`, so it is a script, not a wrapper; never `gh run watch`, which has no bound. It prints `wait ended state=<finished|pending|none|unreadable>`; that state is not the gate.

  ```bash
  #!/bin/bash
  # ci-wait.sh <pr> [polls]: waits until every workflow run on the PR's head commit has
  # finished, one poll every 60 s, at most <polls> (default 60).
  # Prints "wait ended state=<state>"; the state is not the gate.
  pr="$1"
  polls="${2:-60}"
  for i in $(seq 1 "$polls"); do
    # sleep first: right after a push or a re-run GitHub still shows the old state
    sleep 60
    state=unreadable
    sha=$(gh pr view "$pr" --json headRefOid --jq .headRefOid 2>/dev/null)
    if [ -n "$sha" ]; then
      state=$(gh run list --commit "$sha" --json status --jq 'if length == 0 then "none" elif all(.[]; .status == "completed") then "finished" else "pending" end' 2>/dev/null)
    fi
    again=no
    if [ "$state" = pending ]; then again=yes; fi
    # GitHub may not have started the new runs yet
    if [ "$i" -le 2 ] && [ "$state" = none ]; then again=yes; fi
    if [ "$again" = no ]; then break; fi
  done
  echo "wait ended state=${state:-unreadable}"
  ```

- The CI-gate read, after the wait ended, is three commands: the head SHA; one line per workflow run on that commit; then, for each run that counts, one line per job (a check in the gate's words), `<name>=<STATE> <link>`.

  ```bash
  gh pr view <n> --json headRefOid --jq '"head \(.headRefOid)"'
  gh run list --commit <sha> --json databaseId,workflowName,event,status,conclusion,attempt --jq '.[] | "run \(.databaseId) \(.workflowName) \(.event) \(.status) \(.conclusion) attempt=\(.attempt)"'
  gh run view <run-id> --json jobs --jq '.jobs[] | "\(.name)=\(if .status == "completed" then .conclusion else .status end | ascii_upcase) \(.url)"'
  ```

  - **Which runs count:** every run on the head commit, whatever its workflow or event; of several runs of one workflow for one event only the first one listed, which is the newest. A re-run keeps its run id and shows its latest attempt.
  - **Never green by absence:** the head SHA must equal the SHA you pin. No run listed, or no job line: no check reported, never green. A run that is not `completed success` while its job lines are all `SUCCESS` or `SKIPPED` (jobs not listed yet, a workflow file GitHub could not read) is not green either. A read that fails: retry it once.
  - **Only GitHub Actions:** a check from anywhere else (a hosted CI, a deploy service that posts a status) is not a workflow run, so these reads never show it. A repo with such a check uses the variant in this folder's README ("What to change", item 8) instead of this script and this read.

- The run read, for a FAILURE: the check's link is `…/actions/runs/<run-id>/job/<job-id>`. It prints the run's `attempt` (1 means never re-run) and each job with its step count (`steps=0`: the job never started).

  ```bash
  gh run view <run-id> --json attempt,jobs --jq '"attempt \(.attempt)", (.jobs[] | "\(.databaseId) \(.name) \(.conclusion) steps=\(.steps | length)")'
  ```

- The re-run, only after your parent agreed and only while `attempt` is 1: `gh run rerun <run-id> --failed`, then a new wait.
- The reconcile read, after a merge command failed: `gh pr view <n> --json state,mergeCommit,headRefOid` (`MERGED` with a merge commit: report it; another `headRefOid` than the one you pinned: the head moved).

### Local tests
- The targeted tests: the single-file form of the test command `CLAUDE.md` or `README.md` names; where they name none, the `Test command:` line in this section (the maintainer adds it; this folder's README, "What to change").
- Local browser tests run with 2 workers: with Playwright, `--workers=2` on the command (`npx playwright test <file> --workers=2`). No change to the repo's own config.

### Servers and parallel sessions
- Other sessions run at the same time. A server you start for QA runs on the port your plan notes name (`Port <n>.`), never on the repo's default port, which another session may hold; check that the port is yours (`lsof -nP -iTCP:<port> -sTCP:LISTEN`) before trusting a response. No port in your notes: ask your parent for one.
- Anything that writes a shared file outside your worktree (a database, a cache, a port) runs one session at a time.
- A test that fails only while many sessions run is a load flake when it passes on a rerun of that test alone: say so in the PR body. A test that fails again is red.

### Out of scope and Linear
- Anything out of scope is an observation in Linear: your team's Triage (or Backlog when the team has no Triage), no project. Log it, don't define it: no options or questions in it. Never a TODO file or a code comment alone, never widened into your PR.
- Copy nothing from Linear into the repo that the repo would not hold anyway (Linear may be private while the repo is not).
- Status lives in Linear, never in repo files.

### Never
Production, its secrets or a deploy; another repo; a release, except the one a project session runs under its plan's `release` setting (project playbook). These are the owner's.
