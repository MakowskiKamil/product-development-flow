### Linear
Move your issue to **In Progress** when you start, and check its project in the same step: the first issue started moves the project to In Progress.

### Definition of Done
A change is not done, committed or reported as finished until all of these ran:
1. The tests that cover your change, run locally in the single-file form of the repo's test command (common playbook, "Local tests"), green **and** exit 0. A passing count with a non-zero exit is red. The full suite runs in CI on the PR; run it locally only to reproduce a CI failure, or when `CLAUDE.md` asks for it (then do it and tell your parent).
2. `/review` on the diff, before the commit that lands it.
3. `/qa` on what the change does: a page at the widths the QA playbook names, a command or an API route as a caller uses it.
4. Each acceptance criterion of the issue has a test, or a reported live check (the command and its observed output).

Which tests cover your change, in this order: the tests you added or changed; the tests of the source files you changed; the tests the acceptance criteria name; the whole layer (all unit tests, or all browser tests) when you changed a shared module, a config or a test helper that layer reaches. A whole layer runs once, after your last change to it, and never beside your own run of another layer (browser tests after the unit run has ended), unless this playbook says its layers may run side by side. `/review` and `/qa` are no reason to run a layer or a file again; a further run has a cause the PR body names, and the PR body lists every whole-layer run and its cause under `## Test runs` (or `none`). When no test covers the change (text no test reads, a comment), run nothing locally and say so in the PR body: CI runs the full suite.

Every test states its card in a comment directly above it: `protects / fails_when / no_claim`.

### Branch and PR
- Branch: the issue's Linear git branch name from `origin/main`. Before the first push, rebase onto `origin/main` if it moved; after the first push, merge `origin/main` in instead (never force-push).
- PR into `main`, title and body naming the Linear issue id, body opening with `## Behavior changes`.
- Bind the PR right after opening it: use the app's `bind_pr` if the PR bar did not pick it up; a Remote Control session has none, so first `add_repo` (owner and repo from `git remote get-url origin`, access `read`; no clone), then `subscribe_pr_activity`. Then start the one background CI wait (common playbook, "The CI wait and the CI reads"); it wakes you when the checks finish.
- CI: the CI gate (the checks the common playbook's `CI:` line names) green on the head commit, read with the CI-gate read after the wait ended. A job that never started (zero steps, an annotation about billing or a spending limit) is not code: `[BLOCKED]` to your parent, no merge.

### Merge command
Only when your merge rule says you merge (`self`, or `owner` after `go`): `gh pr merge <n> --merge --match-head-commit <sha>`. Afterwards check the push run on `main` once with `gh run list --branch main --limit 3`; a red run goes to your parent as `[BLOCKED]`, never left. Move the issue to Done and check its project in the same step.
