# The example playbook

A playbook carries one repo's workflow into every session that works on it. `flow` puts its text into section 3 of each session's card, next to the role brief from `roles/`, which stays the same for every repo. This folder is a complete playbook for a repo that works with GitHub pull requests into `main` and keeps its specs and issues in Linear. In the repo it is a template (its `config.json` says `"template": true`): `flow` refuses to start a session from it directly. A copy made by `flow init --repo` drops that mark and is your own playbook.

## Start a playbook from it

```
flow init --playbook <name> --repo <path to your repo> --linear https://linear.app/<your-workspace>
```

This copies the folder to `~/.product-dev-flow/playbooks/<name>/`, sets `repo`, `linearWorkspaceUrl` (and `baseBranch` with `--base <branch>`) in its `config.json`, removes `"template": true`, and creates the state dir with `<name>` as its default playbook. The md files work as they are; edit them when your repo's workflow differs.

A second repo's playbook, once the state dir exists:

```
mkdir -p ~/.product-dev-flow/playbooks && cp -R <your clone>/playbooks/example ~/.product-dev-flow/playbooks/<name>/
```

then edit its `config.json` (set `repo`, `linearWorkspaceUrl` and `baseBranch`, delete the `"template": true` line) and start sessions with `--playbook <name>`.

Playbooks are found in `~/.product-dev-flow/playbooks/` first, then in the repo's own `playbooks/`; a name in both takes the private one. `FLOW_PLAYBOOKS` replaces both (tests).

## config.json

| Key | What it is | What to change |
| -- | -- | -- |
| `template` | Marks this folder as the template; `flow` refuses a playbook that still carries it. | Nothing: `flow init --repo` removes it. Delete it by hand in a `cp -R` copy. |
| `repo` | The main checkout of your repo. Sessions get their worktrees under it (`claude --bg -w`); `~/` is expanded. | Your repo's path (`--repo` sets it). |
| `baseBranch` | The branch PRs go into; the keeper reads it to tell merged branches. | Your base branch (`--base` sets it). The md files say `main` and tell sessions to read `baseBranch` for it. |
| `linearWorkspaceUrl` | Your Linear workspace, e.g. `https://linear.app/<your-workspace>`. Cards link each issue under it. | Your workspace (`--linear` sets it). |
| `permissionMode` | The Claude Code permission mode sessions start in. `auto` lets a session run without a prompt for each tool. | Keep `auto` unless you want to approve every step. |
| `models` | Short names for model ids, used by `defaults`, plan entries and `--model`. | Add or remove ids your account has. |
| `defaults` | `[model, effort]` per role: `initiative`, `project`, `hygiene`, `build`, `review`, `qa`. | Here every role starts on `opus` at effort `high`. |

A single session overrides its defaults with `flow spawn … --model <key or claude-… id> --effort <low|medium|high|xhigh|max>`; a project's plan of sessions sets model and effort per issue and role. A first session that only reads its card can start with `--model haiku`.

## The md files

| File | Goes into the card of | What it says |
| -- | -- | -- |
| `common.md` | every role | Read first, worktree setup per role, merging, the CI wait and the CI reads, local tests and 2 browser workers, parallel servers, out-of-scope findings, what is never yours. |
| `initiative.md` | the initiative session | How initiatives and projects are named and share `main`. |
| `project.md` | each project session | The owner-steps issue, what goes into plan notes, models, merge and release. |
| `hygiene.md` | the hygiene session | Where observations land, plan notes, merge and release for small fixes. |
| `build.md` | build sessions | Linear status, Definition of Done and which tests to run, branch and PR, the merge command. |
| `review.md` | review sessions | Checking out the PR head detached, what to review, reading CI, targeted tests, merge, what goes to the owner. |
| `qa.md` | QA sessions | Where and how to test, findings, browser rules. |

## What to change

Anything that is not true for your repo. Go through this list in your private copy:

1. **The test command.** It comes from your repo's `CLAUDE.md` or `README.md`, so the md files never name it. Sessions run single test files locally and the full suite in CI, so they need both forms. If your repo names neither, add one line to `common.md` under "Local tests", e.g. `Test command: <full command>; one file: <command> <file>`.
2. **The CI checks.** The `CI:` line in `common.md` says every check GitHub reports on the PR. If your CI skips jobs by design (path filters, jobs that run only on `main`), starts jobs only after others finish (`needs:`), runs several workflows, has another check source (a bot or app status) or a workflow that can queue (`concurrency:`), list the required checks there by name instead, only checks that run on every PR, each as the CI-gate read in `common.md` prints it (a matrix job with its suffix, e.g. `test (22)`). That read shows GitHub Actions jobs only: with another check source, also take the variant in item 8. A repo without CI writes `CI: none`: sessions then keep the local merge check before each merge.
   - **Docs-only PRs (optional).** If your CI runs a smaller check set on a PR that changes only documentation, name that set on the same `CI:` line: the paths that count, the checks that must be green and the checks the workflow must report as skipped (skip them per job, so they are still reported). A file a test reads does not count as documentation. Leave out if your repo has no such run.
3. **Browser tests.** `common.md` passes `--workers=2` for Playwright. Another runner: write its way to run 2 workers there instead. Change only the command, never the repo's config.
4. **Install steps.** They come from `CLAUDE.md` or `README.md`; add a line to `common.md`'s setup only if your repo names none.
5. **The release run (optional).** If your repo releases with a PR from one long-lived branch into another, fill in the `<…>` names in `project.md` under "Merge and release": the release-run read (the branch, the workflow file) and the target-branch check. Sessions then merge the release PR on the branch's own green run of that commit. Leave out if your repo has no such run (delete that item).
6. **Release notes (optional).** If your repo keeps a changelog, fill in the `<…>` names in `project.md` under "Merge and release", "Release notes": the changelog file, the form of the heading and of the tag, and where the section is written (the release PR, or a PR of its own). Project sessions then write a section for every release and publish it as a GitHub release with the same text. Until you fill it in, no section is written. Delete that item if your repo keeps no changelog.
7. **Private names.** Names of real repos, people or workspaces belong in your private copy only, never in this template.
8. **Checks from outside GitHub Actions (optional).** The wait and the CI-gate read in `common.md` work with any token that can read the repo's pull requests and Actions, but they see workflow runs only. If a check on your PRs comes from somewhere else (a hosted CI, a deploy service that posts a status), replace both in `common.md` with the Checks API variant below. It sees every check, but it needs a token that can read checks: the login of `gh auth login` or a classic token. A fine-grained personal access token cannot hold that permission and gets a 403. Leave out if all your checks are GitHub Actions jobs.
   - **The wait** goes on while the checks are pending (`gh pr checks` exits 8) and, in the first two polls, while GitHub reports no checks yet. It is saved and started the same way, and prints `wait ended rc=<code>`; that code is not the gate. Put it in place of the script, and say so in the text above it.

     ```bash
     #!/bin/bash
     # ci-wait.sh <pr> [polls]: waits until the PR's checks finish, one poll every 60 s,
     # at most <polls> (default 60). Prints "wait ended rc=<code>"; the code is not the gate.
     pr="$1"
     polls="${2:-60}"
     for i in $(seq 1 "$polls"); do
       # sleep first: right after a push or a re-run GitHub still shows the old checks
       sleep 60
       out=$(gh pr checks "$pr" 2>&1)
       rc=$?
       again=no
       # exit 8: checks still pending
       if [ "$rc" -eq 8 ]; then again=yes; fi
       # GitHub may not have registered the new checks yet
       if [ "$i" -le 2 ] && printf '%s\n' "$out" | grep -q 'no checks reported'; then again=yes; fi
       if [ "$again" = no ]; then break; fi
     done
     echo "wait ended rc=$rc"
     ```

   - **The CI-gate read** prints the head SHA, then one line per check, `<name>=<state> <link>`. Put it in place of the three commands and the rules under them. The head SHA must equal the pinned SHA; only the `head` line and no check line means no check reported, never green; a read that fails is retried once.

     ```bash
     gh pr view <n> --json headRefOid,statusCheckRollup --jq '"head \(.headRefOid)", (.statusCheckRollup[] | if .__typename == "CheckRun" then "\(.name)=\(if .status == "COMPLETED" then .conclusion else .status end) \(.detailsUrl)" else "\(.context)=\(.state) \(.targetUrl)" end)'
     ```

   - **The release run** (item 5), if you use it: in `project.md`, the copied wait script's call to replace is then `gh pr checks`, not `gh run list`.
9. **Update after the release (optional).** Only when this playbook's `repo` is your clone of `flow` itself: write `yes` in place of the `<…>` in `project.md` under "Merge and release", "Update after the release", and turn the update on with `flow update on`. Project sessions then ask the keeper to pull that clone after each release. For any other repo delete that item; `flow update request` refuses there.
