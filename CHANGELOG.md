# Changelog

What changed in product-development-flow, written for people who run `flow` from a clone, newest release first.

Releases are named by their date (UTC); a second release on the same day ends in `.2`. There are no version numbers and no compatibility promise: `main` is the only supported state, and the `version` in `package.json` says nothing. To hear about a release, open the repo on GitHub and choose Watch → Custom → Releases.

## 2026-12-29

One change landed on `main`. Pull with `git pull --ff-only`. There is nothing else to do unless your sessions' GitHub login is, or will become, a fine-grained personal access token. Then, in your own playbook's `common.md`, replace the two list items "The wait is a poll loop" and "The CI-gate read" whole with the ones in `playbooks/example/common.md` under "The CI wait and the CI reads": their text, the script, the three commands and the three rules under them. If you filled in the release PR item of your `project.md`, take its "No run yet" sentence from `playbooks/example/project.md` as well. Run `flow refresh all` and send each session it names the message `Card updated: the CI wait script changed, save it again`.

CI reads without the Checks API (PR #16, 29 December). The example playbook's CI wait and CI-gate read no longer call GitHub's Checks API. They read the workflow runs on the pull request's head commit and the jobs of those runs through the Actions API, with `gh run list --commit <sha>` and `gh run view <run-id> --json jobs`. A fine-grained personal access token cannot hold the permission to read checks, so a session signed in with one was refused by `gh pr checks` and by the status rollup of `gh pr view`; the new commands work with any token that can read the repo's pull requests and Actions. The wait script keeps its name, its arguments and its bound of 60 polls, and now prints `wait ended state=<finished|pending|none|unreadable>`. The read still prints one `<name>=<STATE> <link>` line per job, and the rules under it say which runs count and that a missing run or job is never green. These commands see GitHub Actions only. If a check on your pull requests comes from somewhere else, such as a hosted CI or a deploy service that posts a status, use the Checks API form: it is item 8 of "What to change" in `playbooks/example/README.md`, whole and ready to paste. That form needs a login that can read checks, the browser login of `gh auth login` or a classic token, so such a repo cannot use a fine-grained token for its sessions. A playbook you copied before this release holds the Checks API form already, and it keeps working with such a login. The role briefs and `flow` itself are unchanged.

## 2026-12-27

One change landed on `main`. Pull with `git pull --ff-only`, then run `flow refresh all` and send each session it names a message that starts `Card updated:`, so that it reads its card again.

Release notes (PR #14, 27 December). The repo now has a changelog, `CHANGELOG.md`, and from this release on every release is also published on the repo's Releases page on GitHub under its date, with the same text. Everything since 29 November is in the changelog's older sections. To get an email for each release, choose Watch → Custom → Releases on the repo's GitHub page. The project brief has a new step, "Release notes": when a playbook names a changelog, the project session writes the section at release time and publishes the release after the merge. Your own playbook names none, so your sessions do nothing new until you copy the "Release notes" item from `playbooks/example/project.md` (under "Merge and release") into your own playbook's `project.md` and fill in its `<…>` names; item 6 of the list in `playbooks/example/README.md` says what they are. README section "Updating".

## 2026-12-26

Three changes landed on `main`, ending at 49c1e02. Pull with `git pull --ff-only`, then run `flow refresh all` so running sessions get the new briefs.

Dashboard (PRs #10 to #13, 26 December). `flow dashboard` serves one page with the whole hierarchy, initiative to project to issue to step, each row with one status: Planned, In progress or Done. Phone first, and it scales up to a larger screen. It reads this Mac's state directory and nothing else; no action on a session is possible from it. Three ways to run it: locally, at `http://localhost:4680` by default; hosted on any Node host behind a Google sign-in with an allow list of accounts, where the Mac pushes its snapshot with `flow dashboard push-config <url>`; or kept running by a LaunchAgent that `flow dashboard install` prints and never installs for you. `flow dashboard snapshot` prints the same data as one JSON object. README section "Dashboard".

Owner steps hold the project (PR #9, 26 December). A project's "Owner steps" issue now counts toward the project. The project stays In Progress in Linear, and its project session stays open and idle, until you move that issue to a final status. Ticked lines and messages do not count. The waiting session reminds you after seven days, and the wait does not hold the initiative's order. A project with open steps and no session is held by its initiative session until you say the steps are closed. Before this, the issue stayed open on its own while the project said Completed.

Load sampler every minute (PR #8, 19 December). The load log samples every 60 seconds instead of every five minutes, so a test run of two or three minutes no longer falls between samples. If you installed the sampler before this, run the turn-off lines and then the install lines from `flow load install` once. `flow load today` and `flow load 7d` summarize as before; a month of samples is about 4 MB.

## 2026-12-16

Three changes landed on `main`. Pull with `git pull --ff-only`, then run `flow refresh all` so running sessions get the new briefs.

Machine load log (PRs #6 and #7, 16 December). `flow load sample` writes one line about how busy the Mac is: load averages, swap, free memory, headless browsers, test runners, and how many flow sessions run by role. A LaunchAgent runs it every five minutes; `flow load install` prints the lines to install it and installs nothing itself. `flow load today`, `flow load 7d` or `flow load 2026-12-16` summarize a period: median, p90 and peak, and the busiest moments with what was running. Files go to `~/.product-dev-flow/load/<month>.csv`, outside the state git. Optional, macOS only. README section "Load log".

Fewer repeated test runs (PR #5, 15 December). The build and review briefs now say that each test layer runs at most once per task, after the last change to it, and that browser specs run after the unit run, never beside it. A release PR merges on a green run of its exact head commit, so a develop-to-main PR does not wait for a second run of the same tree. Docs-only PRs can name a smaller check set. The example playbook shows the gate lines; your own playbook needs the matching lines.

Archiver hand-off (PR #4, 12 December, for clones older than that). When a session is archived, its entry in the Claude app can stay as "disconnected", because Claude Code's own archive request at exit has no retry. `flow archive` now stores the app session id and prints a `tell` line; the parent session sends it to a long-lived app session you create once, which archives the entry. `flow archiver "<name>"` configures the name. README section "Archiver".

Also since 9 December: the keeper gives `claude rm` 120 seconds and repairs a worktree whose removal was interrupted, instead of reporting it as uncommitted forever (PRs #2 and #3).

## 2026-11-29

One change landed on `main`. Pull with `git pull --ff-only`, then run `flow refresh all` so running sessions get the new briefs.

Targeted tests, merge on green CI (PR #1, 29 November). Build sessions run only the tests that cover their change. The full suite runs in CI, and locally only to reproduce a CI failure or when the repo's own instructions ask for it. Where your playbook names CI checks, green CI on the exact head commit replaces the full local run before a merge; `CI: none` keeps the local run. Review sessions read the diff and CI instead of running the suite again, and QA sessions run no test suites. Sessions wait for CI with one bounded poll script instead of `gh pr checks --watch`. Local browser tests run with 2 workers. The example playbook has the new sections "The CI wait and the CI reads" and "Local tests"; your own playbook needs the matching lines.
