// What `flow report` takes from GitHub: the pull requests and the workflow runs of every
// playbook's repo, through one `gh` listing each.
// WHY only these two listings: a session's GitHub token can be one that may not read the
// Checks API, so no call here asks for checks.
// The answers are GitHub's own format: a field that is missing becomes undefined (printed
// as n/a), never a guess. A listing that fails costs its own rows, never the report.

import { execFileSync } from "node:child_process";
import { envOverride, firstLine } from "./fail.mjs";
import { DAY_MS, localDate, timeOf } from "./period.mjs";
import { isTemplatePlaybook, loadPlaybook, playbookNames } from "./playbook.mjs";
import { git } from "./state.mjs";

const TIMEOUT_MS = 60_000;
const LIMIT = 1000;
const MAX_BUFFER = 64 * 2 ** 20;

// --- the repos ------------------------------------------------------------------------------

// The forms of a github.com remote: a URL (https, ssh or git, with or without a user and a
// port; ssh.github.com is GitHub's SSH over port 443) and git's short form user@host:path.
const URL_HOST = String.raw`[a-z+]+://([^/@]*@)?((www|ssh)\.)?github\.com(:\d+)?/`;
const SHORT_HOST = String.raw`([^/@:]+@)?github\.com:/?`;
const GITHUB_REMOTE = new RegExp(String.raw`^(${URL_HOST}|${SHORT_HOST})(?<repo>[\w.-]+/[\w.-]+?)(\.git)?/?$`, "i");

// "owner/name" of a remote's address, undefined when it is not on github.com.
export function githubRepo(address) {
  return address.trim().match(GITHUB_REMOTE)?.groups.repo;
}

// Every playbook that is not a template with its repo's name on GitHub, as
// [{ playbook, repo }], and a line for each one without.
export function readRepos() {
  const repos = [];
  const notes = [];
  let names = [];
  try {
    names = playbookNames().filter((name) => !isTemplatePlaybook(name));
  } catch (error) {
    notes.push(`n/a: the playbooks: ${firstLine(error)}`);
  }
  for (const playbook of names) {
    try {
      const address = git(loadPlaybook(playbook).repo, ["remote", "get-url", "origin"], { allowFail: true });
      const repo = githubRepo(address ?? "");
      if (repo) repos.push({ playbook, repo });
      // WHY without the address: it can hold a token.
      else notes.push(`n/a: playbook ${playbook}: origin is not a GitHub repo`);
    } catch (error) {
      notes.push(`n/a: playbook ${playbook}: ${firstLine(error)}`);
    }
  }
  return { repos, notes };
}

// --- the listings ---------------------------------------------------------------------------

function gh(args) {
  const bin = envOverride("FLOW_GH") ?? "gh"; // outside the try: a test without it must stop
  let output;
  try {
    output = execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: MAX_BUFFER });
  } catch (error) {
    // gh says on stderr what went wrong; Node's own message would only repeat the command.
    const stderr = String(error.stderr ?? "").trim();
    return { rows: [], error: stderr ? firstLine({ message: stderr }) : firstLine(error) };
  }
  let rows;
  try {
    rows = JSON.parse(output);
  } catch {
    return { rows: [], error: "the answer is not valid JSON" };
  }
  return Array.isArray(rows) ? { rows } : { rows: [], error: "the answer is not a list" };
}

// One listing (command: "pr list" or "run list") per repo. Returns its rows, each with the
// name of its playbook, and the lines that go under a table's Limits.
function listAll(repos, command, args) {
  const answers = new Map(); // two playbooks can share a repo: it is asked once
  const rows = [];
  const notes = [];
  for (const { playbook, repo } of repos) {
    if (!answers.has(repo)) answers.set(repo, gh([...command.split(" "), "-R", repo, "--limit", String(LIMIT), ...args]));
    const answer = answers.get(repo);
    rows.push(...answer.rows.map((row) => ({ playbook, ...row })));
    if (answer.error) notes.push(`n/a: playbook ${playbook}: gh ${command}: ${answer.error}`);
    if (answer.rows.length === LIMIT) notes.push(`playbook ${playbook}: gh ${command}: the listing was cut at ${LIMIT} rows`);
  }
  return { rows, notes };
}

const PR_FIELDS = "number,state,createdAt,mergedAt,closedAt,headRefName,isCrossRepository";

// Times are epoch ms, undefined when GitHub gives none. fork: its branch is in another repo.
export function listPullRequests(repos) {
  const { rows, notes } = listAll(repos, "pr list", ["--state", "all", "--json", PR_FIELDS]);
  const pullRequests = rows.map((row) => ({
    playbook: row.playbook,
    number: row.number,
    branch: row.headRefName,
    fork: row.isCrossRepository,
    state: row.state,
    opened: timeOf(row.createdAt),
    merged: timeOf(row.mergedAt),
    closed: timeOf(row.closedAt), // also set by a merge
  }));
  return { pullRequests, notes };
}

const RUN_FIELDS = "databaseId,workflowName,event,headBranch,headSha,attempt,status,conclusion,createdAt,startedAt,updatedAt";

export function listRuns(repos, { from, to }) {
  // WHY a day more on both sides: GitHub reads these dates as UTC, the period is local.
  // WHY not before 1970: GitHub then answers with no run at all, and no error.
  const created = `${localDate(Math.max(from - DAY_MS, DAY_MS))}..${localDate(to + DAY_MS)}`;
  const { rows, notes } = listAll(repos, "run list", ["--created", created, "--json", RUN_FIELDS]);
  const runs = rows.map((row) => {
    const over = row.status === "completed"; // before that, updatedAt is only the last change
    return {
      playbook: row.playbook,
      id: row.databaseId,
      workflow: row.workflowName,
      event: row.event,
      branch: row.headBranch,
      sha: row.headSha,
      attempt: row.attempt,
      created: timeOf(row.createdAt),
      started: timeOf(row.startedAt),
      ended: over ? timeOf(row.updatedAt) : undefined,
      conclusion: over ? row.conclusion : undefined,
    };
  });
  return { runs, notes };
}

// The pull request a run belongs to: the one of the same repo and head branch that was open
// when the run was created; undefined without one, or when several fit.
// WHY the event for a fork: its branch often has the name of the base branch (main), so
// only a run its pull request started is known to be its own.
export function pullRequestOf(run, pullRequests) {
  const fits = pullRequests.filter(
    (pr) =>
      pr.playbook === run.playbook &&
      pr.branch === run.branch &&
      (!pr.fork || run.event === "pull_request") &&
      pr.opened <= run.created &&
      (pr.closed === undefined || run.created <= pr.closed),
  );
  return fits.length === 1 ? fits[0] : undefined;
}
