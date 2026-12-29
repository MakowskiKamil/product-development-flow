### Linear in this repo
- The `Owner steps: <project name>` issue is in your team, in your project, assigned to the owner, in Backlog (never Triage: it is not an observation). The owner closes it when its steps are done; closed is Done, Canceled or Duplicate. It counts for the project: the project stays In Progress until this issue is closed and every other issue is Done, then moves to Completed. An issue reopened for a late step goes back to Backlog.
- Nothing moves Linear projects for you: you check the project whenever an issue moves.
- The deletion rule's `git grep -w <id>` runs in your own worktree, which shares the repo's history: `git fetch origin main`, then `git grep -w <id> origin/main`. Never run git in the main checkout.

### Plan notes
Each issue's plan `notes` carry what its sessions need to work beside the others:
- **Port:** one per issue that runs a server, distinct across the issues running at the same time, never the repo's default port (e.g. `Port 3105.`).
- **Files owned** and files the session must not touch while another issue owns them.
- **Predecessor:** the issue whose merge it waits for, as a `waits` entry (`"<issue id> merged"`).
- What QA exercises: the pages, commands or routes the issue touches.

### Models
Defaults come from `config.json`. Raise a session's model or effort in the plan for spec-heavy or risky issues; lower it for small, mechanical ones.

### Merge and release
- `merge: "self"` is the owner's approval of that PR given in advance (common playbook, "Merging"); propose it with that in mind.
- The release is yours, under the plan's `release` setting. In this repo a release is: every issue of your project merged into `main`, its QA clean, and the owner told what to pull and what changed. If `CLAUDE.md` describes a deploy, the release follows `CLAUDE.md` instead.
- `release: "self"` is the owner's approval of this release given in advance; `release: "owner"` means you release only after the owner's go. `flow phase <project> closed` comes after the release.
- **A release PR** (optional, only for a repo that releases by merging one long-lived branch into another; the maintainer fills in the `<…>` names below, and until then the PR's own run is the gate): its gate is the push run of `<release branch>` on the head commit (`<sha>`, the PR's head). First `git fetch origin <target branch> <release branch>`, then:
  1. **Target branch:** `git merge-base --all origin/<target branch> <sha>` prints the base, exactly one line (more than one: `[BLOCKED]`). Then `git diff --quiet <base> origin/<target branch>`: exit 0 means the target carries nothing the head lacks. Exit 1 is a real difference: `git diff --stat <base> origin/<target branch>` names the files, the release stops until the target is merged back into `<release branch>`, and the new head needs its own green run. Any other exit code, or no base, is a failed command: fetch and retry once, then `[BLOCKED]` with its error text.
  2. **The release-run read:** the runs on that commit, then the jobs of the deciding run.

     ```bash
     gh run list --commit <sha> --branch <release branch> --workflow <workflow file> --event push --json databaseId,status,conclusion,createdAt --jq '.[] | "\(.databaseId) \(.status) \(.conclusion) \(.createdAt)"'
     gh run view <run-id> --json jobs --jq '[.jobs[].conclusion | select(. != "skipped")] | length > 0 and all(. == "success")'
     ```

     The newest completed run decides: `success` with the second command printing `true` is green (every job that ran must be success; a job the workflow skipped does not count); `cancelled` counts as no run yet; anything else is red, `[BLOCKED]` with the sha and the read's output, and so is a check on the PR that already failed on that commit (the common playbook's CI-gate read shows it). No run yet: one background wait, a copy of the common playbook's wait script with two changes: the first command in place of its `gh run list` call, and the loop going on until the newest completed run it lists is not `cancelled` (the script's own condition ends once every run on the commit has finished, a cancelled one too). The bound stays at 60 polls.
  3. **The merge:** where a guard or a branch rule refuses a merge while a check is pending, one short wait first with the common playbook's script and a small bound, `bash $CLAUDE_JOB_DIR/tmp/ci-wait.sh <n> 5`, never `--watch` (it has no bound). Then the merge command once; a refusal is `[BLOCKED]` with its error text, never a retry loop.
- **Release notes** (optional, only for a repo that keeps a changelog; the maintainer fills in the `<…>` names in the first two lines below, and until then this playbook names no changelog and sessions write no section):
  1. **The section:** in `<changelog file>`, newest first, under the line `## <heading>`, where `<heading>` is `<heading form, e.g. the UTC date of the release, with a number added for a second release on one day>`, with nothing else on that line. It is written in `<the release PR, or a PR of its own and its branch name>`.
  2. **The tag:** `<tag>` is `<tag form, e.g. a prefix plus the heading>`, on `<sha>`, the merge commit that brought the section into the branch your users pull (for a release PR, its target branch).
  3. **Is the tag free?** `git ls-remote --exit-code --tags origin refs/tags/<tag>`, before you write the section and again before you publish: exit 2 means free. Exit 0 means taken: `release blocked`, and never move or delete a tag. Any other exit code is a failed command: retry once, then `release blocked` with its error text.
  4. **Cut and publish,** after the merge and a `git fetch origin`. The first command takes the section's text from the file. The second publishes it only when there is some, and then reads the release back: the tag, `draft=false` and its link. No such line, or an exit code other than 0, is `release blocked`; never type the text yourself instead.

     ```bash
     git show <sha>:<changelog file> | awk -v h="## <heading>" '$0==h{on=1;next} on&&/^## /{exit} on' > "$CLAUDE_JOB_DIR/tmp/release-body.md"
     grep -q '[^[:space:]]' "$CLAUDE_JOB_DIR/tmp/release-body.md" &&
       gh release create <tag> --target <sha> --title "<heading>" --notes-file "$CLAUDE_JOB_DIR/tmp/release-body.md" &&
       gh release view <tag> --json tagName,isDraft,url --jq '"\(.tagName) draft=\(.isDraft) \(.url)"'
     ```

- **Update after the release** (optional, only for a playbook whose `repo` is the clone `flow` itself runs from; the maintainer writes `yes` in place of the `<…>` here, and until then this playbook names no update request and sessions make none). Update request: `<yes, if this repo is that clone>`. The keeper pulls that clone to the release commit and rebuilds the cards, when the owner turned that on (`flow update on`).
  1. **Request,** after the release is published and read back, with the `<sha>` and `<tag>` of the release notes: `flow update request <project> --commit <sha> --tag <tag>`. It prints `update <tag>: requested`.
  2. **Two refusals are the owner's:** `keeper update is off` (the owner pulls and runs `flow refresh all`), and `release <tag> changes the keeper: …` (the owner previews the new keeper and pulls; then make the request again, and the keeper rebuilds the cards). `commit <sha> is unknown`: `git fetch origin` in your worktree, then the request again.
  3. **Wait:** save this once as `$CLAUDE_JOB_DIR/tmp/update-wait.sh` and start it with `bash $CLAUDE_JOB_DIR/tmp/update-wait.sh <tag>` with `run_in_background`. It reads the status every 60 seconds, at most 20 times (four keeper runs), and ends at `done`.

     ```bash
     #!/bin/bash
     # update-wait.sh <tag> [polls]: waits until the keeper has done the update, one poll
     # every 60 s, at most <polls> (default 20). Prints "wait ended <the status line>".
     tag="$1"
     polls="${2:-20}"
     for i in $(seq 1 "$polls"); do
       sleep 60
       out=$(flow update status "$tag" 2>&1)
       line="${out%%$'\n'*}"
       case "$line" in "$tag: done "*) break ;; esac
     done
     echo "wait ended $line"
     ```

  4. **Done:** `flow update status <tag>` prints the names under `tell:`; send each `Card updated: <one line>`.
  5. **Not done after 20 polls:** push `<push path>: update waiting: <reason>` and ask the owner, who can still pull and run `flow refresh all` by hand.
- The merge of the release record or docs PR ends the release: do not wait for the run on the branch it merged into, unless this playbook names a run that merge must still pass.
