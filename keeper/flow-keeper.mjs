#!/usr/bin/env node
// flow-keeper: keeps every Remote Control background session on this Mac alive until
// it is archived, and cleans up after the archived sessions flow started.
// Ported from an earlier hand-written keeper script (same rules), plus the spec's
// additions for sessions that have a flow record.
//
// WHY this exists: `claude --bg` sessions die on a reboot, and the background service
// retires any session that sits idle for 8 hours. Both show in the app as
// "Remote Control disconnected".
// - A pinned session is never retired. Pins live in ~/.claude/jobs/pins.json, the same
//   file Ctrl+T writes in the `claude agents` view.
// - Archiving in the app does not stop the local process. The session's transcript
//   records "...ended or archived from another device or app (code 4090)" instead.
//   Starting it again would unarchive it, so the latest Remote Control event in the
//   transcript decides: "/remote-control is active" means keep it, the 4090 notice
//   means the owner let it go.
//
// Each run (launchd: at login and every 5 minutes):
//   live session     -> pin it, and start it again (bare --resume) if its process is gone
//   archived session -> unpin it, and stop its process if it still runs
// Sessions with a flow record (sessions/<slug>/record.json in the state dir) also get:
//   - record `archived` counts as archived even without the 4090 notice (flow archive
//     leaves none); a 4090 notice sets the record to `archived`. `running` and `done`
//     are both live.
//   - cleanup once the process is gone: claude rm, the worktree-<slug> branch and the
//     merged lane branch deleted, `cleanedAt` set; or the reason logged and retried.
//     A lane branch not deleted yet is listed in the record's branchesLeft and
//     deleted by a later run once origin/<base> contains it and -d accepts it.
//   - an archived parent with open children is logged once as ORPHAN.
// Sessions without a record (started by hand) get the old rules only: never cleaned.
// Last, and only when the owner turned it on (flow update on): one requested update of
// the clone this file sits in, after a release (see "the update after a release").
//
// --dry-run prints the decisions without acting (no claude stop/rm/resume, no pin or
// record writes, no git fetch). --install [--replace <label>] prints the LaunchAgent
// install commands (with --replace: the switch away from that older LaunchAgent);
// --plist prints the rendered LaunchAgent plist. Neither installs anything.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appSessionIdOfState,
  claudeBin,
  findTranscript,
  guardJob,
  heldByService,
  listBackgroundSessions,
  listJobStates,
  pidRunning,
  readJobStateLoose,
  readPins,
  readRoster,
  remoteControlStatus,
  removeJob,
  runBackground,
  runClaude,
  updatePins,
} from "../lib/claudeJobs.mjs";
import { render } from "../lib/cards.mjs";
import { FlowError } from "../lib/fail.mjs";
import { CLONE, isAncestor, isThisClone, keeperFilesChanged, keeperUpdateOn, lastLoggedLine, readRequests, rememberLoggedLine, setWaiting, shownKeeperFiles } from "../lib/keeperUpdate.mjs";
import { absoluteBin, onPath, quote, refuseWorktreeCheckout, xmlEscape } from "../lib/launchd.mjs";
import { loadPlaybook } from "../lib/playbook.mjs";
import { recordPath } from "../lib/records.mjs";
import { acquireLock, git, now, readJson, stateDir, transact } from "../lib/state.mjs";

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const LABEL = "com.product-dev-flow.keeper";
const ARGS = process.argv.slice(2);
const DRY_RUN = ARGS.includes("--dry-run");
function log(message) {
  console.log(`[${new Date().toISOString()}] ${DRY_RUN ? "(dry run) " : ""}${message}`);
}

// A whole number of milliseconds from the environment, checked once at startup: a bad
// value stops the run (exit 2, see the entry) before any step, instead of reaching
// execFileSync as NaN (or as 0, which Node reads as "no timeout at all").
const ENV_ERRORS = [];
function envMs(name, fallback, { allowZero }) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (/^\d+$/.test(raw) && (allowZero || Number(raw) > 0)) return Number(raw);
  ENV_ERRORS.push(`${name} must be a ${allowZero ? "non-negative" : "positive"} integer (milliseconds), got ${JSON.stringify(raw)}`);
  return fallback;
}

// launchd starts a run every 300 s and never starts a second one while a run is still
// going; the next run simply starts later. No new step starts after this budget, but
// the step under way finishes: a cleanup that starts just inside it can run several
// minutes past the 300 s interval (its git commands 30 s each at worst, a state-lock
// wait 45 s, and claude rm RM_TIMEOUT_MS per attempt, up to 6 attempts in the
// arithmetic bound, although a lock refusal returns in under a second, so about
// 7 minutes in practice). No step is cut short for it.
const RUN_BUDGET_MS = envMs("FLOW_KEEPER_BUDGET_MS", 120_000, { allowZero: true });
const RUN_DEADLINE = Date.now() + RUN_BUDGET_MS;
// The keeper's claude rm: deleting a big worktree (node_modules, a build) under load
// takes longer than the 15 s the spawn rollback allows, and a kill halfway leaves a
// half-deleted worktree. The keeper holds no lock meanwhile.
const RM_TIMEOUT_MS = envMs("FLOW_KEEPER_RM_TIMEOUT_MS", 120_000, { allowZero: false });
// After this many claude rm timeouts in a row a slug is skipped and named for the owner,
// so one stuck job does not use up every run's budget.
const RM_TIMEOUTS_BEFORE_SKIP = 3;
// git status may refresh a worktree's index as a side effect; a dry run writes nothing.
process.env.GIT_OPTIONAL_LOCKS = "0";

function firstLine(text) {
  return String(text).trim().split("\n")[0];
}

// --- flow records ---------------------------------------------------------------

// Read without the lock: every record is written by temp file + rename, so a read
// never sees half a file. Writes go through setRecord (lock, write, commit).
function loadRecords() {
  const dir = stateDir();
  if (!fs.existsSync(path.join(dir, ".git"))) {
    log(`no flow state dir at ${dir}; only the old rules apply`);
    return [];
  }
  const sessions = path.join(dir, "sessions");
  if (!fs.existsSync(sessions)) return [];
  const records = [];
  for (const slug of fs.readdirSync(sessions).sort()) {
    const file = path.join(dir, recordPath(slug));
    if (!fs.existsSync(file)) continue;
    try {
      records.push(readJson(file));
    } catch (error) {
      log(`${slug}: record unreadable (${error.what ?? error.message}); skipped`);
    }
  }
  return records;
}

// The record as it is on disk now: flow archive may have changed it since the run began.
function freshRecord(slug) {
  try {
    return readJson(path.join(stateDir(), recordPath(slug)));
  } catch {
    return null;
  }
}

// Changes one record under the state lock. stillWanted(current) re-checks the record
// as it is now (another flow command may have changed it since it was read).
// drop: keys removed in the same write.
function setRecord(slug, changes, message, stillWanted, drop = []) {
  if (DRY_RUN) return false;
  try {
    return transact(message, (ctx) => {
      const current = ctx.readJson(recordPath(slug));
      if (!stillWanted(current)) return false;
      const next = { ...current, ...changes };
      for (const key of drop) delete next[key];
      ctx.writeJson(recordPath(slug), next);
      ctx.commit(message);
      return true;
    });
  } catch (error) {
    log(`${slug}: record not updated (${error instanceof FlowError ? error.what : error.message}); retried next run`);
    return false;
  }
}

const isArchived = (record) => record.status === "archived";

// --- keep-alive: the old keeper's rules, plus record status -----------------------

function decide(session, record, roster) {
  const state = readJobStateLoose(session.id);
  // Never had Remote Control: not ours to keep. flow starts every session with it.
  if (!record && !state?.bridgeSessionId) return null;
  const label = `${session.id} (${session.name})`;
  const transcript = findTranscript(state, session.sessionId);
  const transcriptStatus = transcript ? remoteControlStatus(transcript) : null;
  let status = transcriptStatus;
  let via = transcriptStatus === "archived" ? "4090" : null;
  if (record && isArchived(record)) {
    status = "archived";
    // The 4090 notice stays the reason once its record says archived too: the app already
    // archived that entry, so a later run must not say it still needs archiving.
    via ??= "record";
  }
  if (status === null) {
    log(`${label}: no Remote Control event in its transcript; left alone`);
    return null;
  }
  // A flow session always lives in its worktree; never resume it in the main checkout.
  const workdir = (record ? [state?.worktreePath] : [state?.worktreePath, state?.cwd]).find((dir) => dir && fs.existsSync(dir));
  const processRunning = pidRunning(session.pid);
  // An unreadable roster (null) counts as holding every session: no resume, no cleanup.
  const held = !processRunning && (roster === null || heldByService(roster, session.id));
  return { session, record, label, status, via, running: processRunning || held, held, workdir, appSession: appSessionIdOfState(state) };
}

function updateAllPins(decisions, records) {
  const keep = new Set(decisions.filter((d) => d.status === "active").map((d) => d.session.id));
  const letGo = new Set(decisions.filter((d) => d.status === "archived").map((d) => d.session.id));
  // An archived record unpins its job even when claude agents no longer lists it,
  // unless that job id now belongs to a live session.
  for (const record of records) if (isArchived(record) && record.jobId && !keep.has(record.jobId)) letGo.add(record.jobId);
  const why = (id) => (decisions.find((d) => d.session.id === id)?.via === "4090" ? "archived in the app" : "record archived");
  const change = (pins) => [...pins.filter((id) => !letGo.has(id)), ...[...keep].filter((id) => !pins.includes(id))];

  try {
    const pins = readPins();
    for (const id of keep) if (!pins.includes(id)) log(`${id}: pinned`);
    for (const id of letGo) if (pins.includes(id)) log(`${id}: ${why(id)}, unpinned`);
    if (DRY_RUN) return;
    const result = updatePins(change);
    if (result.warning) log(`pins not written: ${result.warning}; pin changes wait for the next run`);
  } catch (error) {
    log(`pins not written: ${firstLine(error.message)}; pin changes wait for the next run`);
  }
}

// Safety net: if the CLI still made a copy, take the copy down at once. The copy has
// no worktree of its own (verified 2026-10-14), so removing it leaves the lane's files alone.
function removeCopy(decision, output) {
  const copy = output.match(/started a copy as ([0-9a-f]{8})/)?.[1];
  if (!copy) return;
  log(`${decision.label}: the CLI started a copy ${copy} instead; stopping and removing the copy`);
  runClaude(["stop", copy]);
  const removed = removeJob(copy);
  if (!removed.ok) log(`${decision.label}: ${firstLine(removed.message)}`);
}

function act(d) {
  if (d.status === "archived" && d.running) {
    // An archived record says nothing about the app: if its entry stays there, only the
    // app can archive it, so the line names the id. The keeper itself tells nobody.
    const inApp = d.appSession ? `app session ${d.appSession} needs archiving in the app` : "app session id unknown";
    log(`${d.label}: ${d.via === "4090" ? "archived in the app, stopping its process" : `record archived, stopping its process; ${inApp}`}`);
    if (DRY_RUN) return;
    // Only the job that still holds this session (it may have moved, or been reused).
    const target = guardJob(d.session.id, d.session.sessionId);
    if (!target) return log(`${d.label}: job no longer holds session ${d.session.sessionId}; acted on nothing`);
    const stop = runClaude(["stop", target]);
    if (!stop.ok) log(`${d.label}: claude stop failed: ${firstLine(stop.output)}`);
  } else if (d.status === "active" && d.held) {
    // Still shutting down: resuming now would make a copy. Next run decides again.
    log(`${d.label}: down, but the background service still holds it; not started`);
  } else if (d.status === "active" && !d.running) {
    if (!d.workdir) return log(`${d.label}: down, but its worktree is gone; cannot start it`);
    if (d.record && isArchived(freshRecord(d.record.slug) ?? {})) return log(`${d.label}: record archived meanwhile; not started`);
    log(`${d.label}: down, starting it again`);
    if (DRY_RUN) return;
    // WHY no other flags: the session then wakes with its own saved options
    // (name, Remote Control, permission mode). Any flag starts a copy under a new id.
    const result = runBackground(["--bg", "--resume", d.session.sessionId], { cwd: d.workdir });
    if (result.status !== 0) log(`${d.label}: start failed: ${firstLine(result.output || result.error || `exit ${result.status}`)}`);
    removeCopy(d, result.output);
  }
}

// --- cleanup of archived records -------------------------------------------------

function branchExists(repo, branch) {
  return git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { allowFail: true }) !== null;
}

function mergedInto(repo, branch, base) {
  return git(repo, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, `refs/remotes/origin/${base}`], { allowFail: true }) !== null;
}

// Why a branch is still on a record's branchesLeft list. The list stores the reason
// last logged, so a later run logs only when the reason changes.
const NOT_MERGED = "not merged";
const REFUSED = "git branch -d refused";

// Deletes each branch with `git branch -d`, and only when origin/<base> already has
// it. A branch not merged yet (the lane was archived before its PR merged) or one
// -d refuses stays, and is returned in `left` for followBranches on later runs.
function deleteBranches(slug, repo, branches, base) {
  const notes = [];
  const left = [];
  for (const branch of branches) {
    if (!branchExists(repo, branch)) continue;
    if (!mergedInto(repo, branch, base)) {
      notes.push(`branch ${branch} not merged into origin/${base}; left`);
      left.push({ branch, reason: NOT_MERGED });
      continue;
    }
    const deleted = git(repo, ["branch", "-d", branch], { allowFail: true }) !== null;
    notes.push(deleted ? `deleted branch ${branch}` : `git branch -d ${branch} refused; left`);
    if (!deleted) left.push({ branch, reason: REFUSED });
  }
  return { notes, left };
}

// branchesLeft goes into the record only when cleanup left a branch, so a record
// without one looks as it always did. The keeper's bookkeeping while a cleanup waits
// (rmTimeouts, cleanupBlocked) is dropped in the same write, never a second commit.
const stillToClean = (current) => isArchived(current) && !current.cleanedAt;

function markCleaned(record, summary, branchesLeft = []) {
  const changes = branchesLeft.length > 0 ? { cleanedAt: now(), branchesLeft } : { cleanedAt: now() };
  if (DRY_RUN) return log(`${record.slug}: ${summary}; would set cleanedAt`);
  if (setRecord(record.slug, changes, `keeper: ${record.slug} cleaned`, stillToClean, ["rmTimeouts", "cleanupBlocked"])) {
    log(`${record.slug}: ${summary}; cleanedAt set`);
  }
}

// A cleanup that needs the owner is logged once, not every 5 minutes: the record keeps
// the reason in cleanupBlocked, and the line is printed again only when the reason
// changes. A dry run writes nothing, so it prints the line every time.
function blockOnce(record, reason) {
  if (!DRY_RUN && record.cleanupBlocked === reason) return;
  log(`${record.slug}: ${reason}`);
  setRecord(record.slug, { cleanupBlocked: reason }, `keeper: ${record.slug} cleanup blocked`, stillToClean);
}

// The cleanup goes on past every block (guard and skip passed): a stored reason is
// removed now, not only once cleaned, so the same block coming back later is logged
// again. One write, and only for a record that holds one.
function unblock(record) {
  if (record.cleanupBlocked === undefined) return;
  setRecord(record.slug, {}, `keeper: ${record.slug} cleanup unblocked`, stillToClean, ["cleanupBlocked"]);
}

const seconds = (ms) => Math.round(ms / 1000);

// Rule for a job whose claude rm keeps timing out: skipped (and named once) after
// RM_TIMEOUTS_BEFORE_SKIP timeouts in a row, until the owner removes it by hand; then
// no job holds the session and the next run finishes the worktree without claude rm.
// Returns true when the caller must not run claude rm.
function rmSkipped(record, target) {
  if ((record.rmTimeouts ?? 0) < RM_TIMEOUTS_BEFORE_SKIP) return false;
  blockOnce(record, `claude rm ${target} timed out ${RM_TIMEOUTS_BEFORE_SKIP} runs in a row; needs the owner: run claude rm ${target} by hand (README: Troubleshooting › claude rm times out)`);
  return true;
}

// claude rm with the keeper's timeout. On failure it logs `<prefix>claude rm … ; cleanup
// next run` and counts a timeout in the record's rmTimeouts (any other failure ends the
// streak); returns the note for the summary line on success, else null.
function removeForCleanup(record, target, prefix) {
  const removed = removeJob(target, { timeoutMs: RM_TIMEOUT_MS });
  if (removed.ok) return `claude rm ${target} in ${seconds(removed.durationMs)} s`;
  // WHY the cause is named rather than read from the duration: real claude rm may print
  // progress before the kill, and the duration includes any lock-refusal retries.
  const why = removed.timedOut
    ? `timed out after ${seconds(removed.durationMs)} s (FLOW_KEEPER_RM_TIMEOUT_MS is ${RM_TIMEOUT_MS} ms)`
    : `failed after ${seconds(removed.durationMs)} s: ${firstLine(removed.output) || "(no output)"}`;
  log(`${record.slug}: ${prefix}claude rm ${target} ${why}; cleanup next run`);
  const held = record.rmTimeouts ?? 0;
  const count = removed.timedOut ? held + 1 : 0;
  if (count !== held) {
    if (count > 0) setRecord(record.slug, { rmTimeouts: count }, `keeper: ${record.slug} claude rm timed out`, stillToClean);
    else setRecord(record.slug, {}, `keeper: ${record.slug} claude rm failed`, stillToClean, ["rmTimeouts"]);
  }
  return null;
}

// Before any git command in the worktree: the directory must still be that worktree.
// A half-deleted worktree whose .git file is gone makes git resolve to the enclosing
// main checkout, so a status read (and worse, a restore) would act on that instead.
// Returns null when it is the worktree, "gone" when the directory vanished meanwhile,
// else the reason to log. The same directory is compared by device and inode, not by
// path text: the path may go through a symlink, or differ in letter case on macOS.
function notAWorktree(worktreePath) {
  let dir;
  try {
    dir = fs.statSync(worktreePath);
  } catch {
    return "gone";
  }
  const help = "needs the owner (README: Troubleshooting › not a worktree)";
  // One call, three lines: the top of the checkout, its own git dir, the shared one.
  const lines = git(worktreePath, ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"], { allowFail: true })?.trim().split("\n");
  const [top, gitDir, commonDir] = lines?.length === 3 ? lines : [];
  if (!top) return fs.existsSync(worktreePath) ? `not a worktree: ${worktreePath} (git rev-parse failed); ${help}` : "gone";
  let same = false;
  try {
    const resolved = fs.statSync(top);
    same = resolved.dev === dir.dev && resolved.ino === dir.ino;
  } catch {
    // git named a directory that cannot be read: not this one
  }
  if (!same) return `not a worktree: ${worktreePath} (git resolves to ${top}); ${help}`;
  // A main checkout passes the test above; only a linked worktree has a git dir of its
  // own apart from the shared one (git may print either relative to the worktree).
  const linked = path.resolve(worktreePath, gitDir) !== path.resolve(worktreePath, commonDir);
  return linked ? null : `not a worktree: ${worktreePath} (a main checkout, not a linked worktree); ${help}`;
}

// Read again right before git worktree remove --force, which deletes whatever is in the
// worktree: claude rm may have run for minutes since the first read. Returns null when
// it is still only missing tracked files and nothing unpushed, "gone" when the
// directory vanished, else the reason to log. (A commit made meanwhile on a detached
// HEAD would live only in the worktree's reflog, which --force deletes.)
function changedBeforeForce(worktreePath) {
  const blocked = notAWorktree(worktreePath);
  if (blocked) return blocked;
  const entries = readStatus(worktreePath);
  if (entries === null) return `git status failed in ${worktreePath}`;
  if (!entries.every((entry) => entry.code === MISSING)) return `uncommitted: ${shownPaths(entries)}`;
  const listed = git(worktreePath, ["rev-list", "HEAD", "--not", "--remotes"], { allowFail: true });
  if (listed === null) return `git rev-list failed in ${worktreePath}`;
  const count = listed.split("\n").filter(Boolean).length;
  return count > 0 ? `unpushed: ${count} commits` : null;
}

// git status --porcelain -z: entries "XY path" separated by NUL, paths never quoted. A
// rename or copy entry is followed by its original path as one more field, skipped.
// --untracked-files=all: a repo's status.showUntrackedFiles=no must not hide new files.
// Returns [{ code, path }], or null when git status failed.
// 64 MiB and RM_TIMEOUT_MS: with its .gitignore gone, a half-deleted worktree lists
// every file of node_modules one by one, far past Node's default 1 MiB, and under load
// that listing can take longer than git's 30 s; either way the read would fail.
const STATUS_MAX_BUFFER = 64 * 1024 * 1024;
function readStatus(worktreePath, untracked = "all") {
  const raw = git(worktreePath, ["status", "--porcelain", "-z", `--untracked-files=${untracked}`], { allowFail: true, maxBuffer: STATUS_MAX_BUFFER, timeoutMs: RM_TIMEOUT_MS });
  if (raw === null) return null;
  const fields = raw.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const entries = [];
  for (let index = 0; index < fields.length; index += 1) {
    const code = fields[index].slice(0, 2);
    entries.push({ code, path: fields[index].slice(3) });
    if (/[RC]/.test(code)) index += 1;
  }
  return entries;
}

// A path in a log line: quoted when it holds a space or a control character, so a file
// name cannot forge a line or blur where one path ends.
const shownPath = (file) => (/[\s\x00-\x1f\x7f]/.test(file) ? JSON.stringify(file) : file);

function shownPaths(entries) {
  const paths = entries.map((entry) => shownPath(entry.path));
  return (paths.length > 10 ? [...paths.slice(0, 10), `… ${paths.length - 10} more`] : paths).join(", ");
}

const MISSING = " D"; // tracked, index unchanged, file gone from the disk
const UNTRACKED = "??";
const isIgnoreFile = (file) => file.split("/").at(-1) === ".gitignore";

// Decided outside the state lock (fetch, status, rev-list can take seconds); the lock
// is taken only in setRecord and markCleaned, to re-read and write the record.
function cleanup(record, sessions) {
  const slug = record.slug;
  let config;
  try {
    config = loadPlaybook(record.playbook);
  } catch (error) {
    return log(`${slug}: cleanup skipped: ${error instanceof FlowError ? error.what : error.message}`);
  }
  const base = config.baseBranch;
  if (!base) return log(`${slug}: cleanup skipped: playbook ${record.playbook} has no baseBranch`);
  const target = guardJob(record.jobId, record.sessionId);
  const jobState = target ? readJobStateLoose(target) : null;
  const worktreePath = jobState?.worktreePath ?? path.join(config.repo, ".claude", "worktrees", record.worktree);
  const worktreeBranch = jobState?.worktreeBranch ?? `worktree-${record.worktree}`;

  if (!fs.existsSync(worktreePath)) {
    // Nothing on disk to lose: the job (if one still holds the session) goes too.
    const missing = `worktree missing (${worktreePath})`;
    if (!target) return markCleaned(record, missing);
    // A worktree can vanish while its job still hangs: the skip applies here too, and
    // before the dry-run line, so a dry run says what a real run does.
    if (rmSkipped(record, target)) return;
    if (DRY_RUN) return markCleaned(record, `${missing}; would claude rm ${target}`);
    unblock(record);
    const removed = removeForCleanup(record, target, `${missing}; `);
    if (removed) markCleaned(record, `${missing}; ${removed}`);
    return;
  }
  // A worktree another job works in (another session, a copy of this one, a session
  // started by hand inside it) is never ours to remove, even under our slug.
  const inside = (dir) => dir === worktreePath || dir?.startsWith(`${worktreePath}${path.sep}`);
  const user = listJobStates().states.find((state) => state.jobId !== target && (inside(state.worktreePath) || inside(state.cwd)));
  if (user) return log(`${slug}: worktree ${worktreePath} is used by job ${user.jobId}; left`);
  const runner = sessions.find((session) => session.id !== target && inside(session.cwd) && pidRunning(session.pid));
  if (runner) return log(`${slug}: worktree ${worktreePath} is used by running session ${runner.id}; left`);

  const blocked = notAWorktree(worktreePath);
  if (blocked === "gone") return log(`${slug}: worktree gone meanwhile; cleanup next run`);
  if (blocked) return blockOnce(record, blocked);
  // The other claude rm call site: a stuck job is skipped before any work on its
  // worktree (no fetch, no restore), and a dry run says so too.
  if (target && rmSkipped(record, target)) return;
  unblock(record);

  if (DRY_RUN) {
    log(`${slug}: would git fetch origin ${base} (skipped in a dry run; using the last fetched refs)`);
  } else if (git(worktreePath, ["fetch", "-q", "--no-write-fetch-head", "origin", base], { allowFail: true }) === null) {
    return log(`${slug}: git fetch origin ${base} failed; cleanup next run`);
  }
  const statusFailed = () => log(`${slug}: git status failed in ${worktreePath}; cleanup next run`);
  let entries = readStatus(worktreePath);
  if (entries === null) return statusFailed();
  // Commits no remote has; read at most once and reused. null: rev-list failed.
  let unpushedCount;
  const unpushed = () => {
    if (unpushedCount === undefined) {
      const listed = git(worktreePath, ["rev-list", "HEAD", "--not", "--remotes"], { allowFail: true });
      unpushedCount = listed === null ? null : listed.split("\n").filter(Boolean).length;
    }
    return unpushedCount;
  };
  const revListFailed = () => log(`${slug}: git rev-list failed in ${worktreePath}; cleanup next run`);

  // Deleted ignore files are restored first: with its .gitignore gone, a half-deleted
  // worktree shows every ignored file (node_modules, build output) as untracked. Only
  // when nothing is changed but missing and untracked files, and nothing is unpushed:
  // the files are tracked content of a pushed HEAD. Untracked files the restored
  // .gitignore does not cover still keep the worktree (it is then left with its
  // .gitignore back); ones it covers go with the worktree, like any ignored file.
  // And only when another tracked file is missing too (owner, 2026-12-09): a lone
  // deleted .gitignore shows no interrupted removal, and may have been deleted on
  // purpose to add the files it covered; that worktree stays `uncommitted`.
  const ignoreFiles = entries.filter((entry) => entry.code === MISSING && isIgnoreFile(entry.path)).map((entry) => entry.path);
  const otherMissing = entries.some((entry) => entry.code === MISSING && !isIgnoreFile(entry.path));
  const onlyMissingAndUntracked = entries.every((entry) => entry.code === MISSING || entry.code === UNTRACKED);
  let restored = null;
  if (ignoreFiles.length > 0 && otherMissing && onlyMissingAndUntracked && entries.some((entry) => entry.code === UNTRACKED)) {
    if (unpushed() === null) return revListFailed();
    if (unpushedCount === 0) {
      const shownIgnore = ignoreFiles.map(shownPath).join(", ");
      if (DRY_RUN) return log(`${slug}: uncommitted: ${shownPaths(entries)}; would restore ${shownIgnore} and read the status again`);
      // The one write into a worktree: check once more that git still resolves to it.
      const blockedNow = notAWorktree(worktreePath);
      if (blockedNow === "gone") return log(`${slug}: worktree gone meanwhile; cleanup next run`);
      if (blockedNow) return blockOnce(record, blockedNow);
      try {
        // --literal-pathspecs: a path is a file name, never a glob or :(magic).
        git(worktreePath, ["--literal-pathspecs", "checkout", "--", ...ignoreFiles]);
      } catch (error) {
        const reason = firstLine(String(error.message).replace(/^git --literal-pathspecs checkout .*? failed in .*?: /, ""));
        return log(`${slug}: uncommitted: ${shownPaths(entries)}; restore of ${shownIgnore} failed: ${reason}; cleanup next run`);
      }
      restored = `restored ${shownIgnore}`;
      entries = readStatus(worktreePath);
      if (entries === null) return statusFailed();
    }
  }

  // An interrupted removal: only missing tracked files, nothing unpushed. That is what a
  // claude rm killed halfway through deleting the worktree leaves. The name is an
  // inference: a session that deleted tracked files on purpose and was archived before
  // committing leaves the same state. Removing it is safe either way, because the files
  // are tracked content of a pushed HEAD. Anything else stays, as before.
  // A restore is named in whatever line follows it.
  const afterRestore = restored ? `; ${restored}` : "";
  if (!entries.every((entry) => entry.code === MISSING)) return log(`${slug}: uncommitted: ${shownPaths(entries)}${afterRestore}`);
  if (unpushed() === null) return revListFailed();
  if (unpushedCount > 0) return log(`${slug}: unpushed: ${unpushedCount} commits`);
  const interrupted = entries.length > 0 ? `interrupted removal: ${entries.length} tracked files missing, nothing unpushed${afterRestore}` : null;

  // The lane's branch: the record's, else whatever the worktree is on now (a lane
  // switches from worktree-<slug> to its Linear branch; `claude rm` keeps both branches
  // then: checked live 2026-10-26, Claude Code 2.1.310).
  const current = git(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFail: true })?.trim();
  const laneBranch = record.branch ?? (current && current !== worktreeBranch ? current : null);
  // The base branch is never deleted, whatever a record or a worktree says.
  const branches = [worktreeBranch, laneBranch].filter((branch, index, all) => branch && branch !== base && all.indexOf(branch) === index);

  // The missing files are restored only when claude rm will run (a job holds the
  // session): with no job, --force deletes the worktree anyway, and restoring hundreds
  // of files only to delete them is wasted I/O under load.
  const restoreFirst = Boolean(interrupted && target);
  if (DRY_RUN) {
    const restoreNote = restoreFirst ? `restore ${entries.length} tracked files, ` : "";
    log(`${slug}: ${interrupted ?? "clean and pushed"}; would ${restoreNote}claude rm ${target ?? "(no job holds the session)"}, delete ${branches.join(" and ")} if merged into origin/${base}, set cleanedAt`);
    return;
  }
  // Order kept: claude rm first, then the worktree. Removing the worktree first would
  // stop interrupted removals at their source, but how real claude rm treats a job
  // whose worktree is already gone is unverified live. claude rm keeps a job whose
  // worktree has uncommitted changes, and missing tracked files count (Claude Code
  // 2.1.341, seen live 2026-12-10: `kept <id> — its worktree is still at …`), so for
  // an interrupted removal the missing files are restored before it.
  const notes = interrupted ? [interrupted] : [];
  if (restoreFirst) {
    // Safe to write: the status shows nothing but missing tracked files and nothing is
    // unpushed, so the restore only recreates tracked content of a pushed HEAD; nothing
    // is invented and nothing is overwritten. The keeper never runs git clean.
    const blockedNow = notAWorktree(worktreePath);
    if (blockedNow === "gone") return log(`${slug}: worktree gone meanwhile; cleanup next run`);
    if (blockedNow) return blockOnce(record, blockedNow);
    const restoreArgs = ["restore", "--source=HEAD", "--worktree", "--", "."];
    try {
      // RM_TIMEOUT_MS, not git's 30 s: hundreds of files under load take a while, and a
      // kill halfway leaves the same state again (the next run retries).
      git(worktreePath, restoreArgs, { timeoutMs: RM_TIMEOUT_MS });
    } catch (error) {
      const prefix = `git ${restoreArgs.join(" ")} failed in ${worktreePath}: `;
      const message = String(error.message);
      const reason = firstLine(message.startsWith(prefix) ? message.slice(prefix.length) : message);
      return log(`${slug}: ${interrupted}; restore of ${entries.length} tracked files failed: ${reason}; cleanup next run`);
    }
    notes.push(`restored ${entries.length} tracked files`);
  }
  if (target) {
    const removed = removeForCleanup(record, target, notes.length > 0 ? `${notes.join("; ")}; ` : "");
    if (!removed) return;
    notes.push(removed);
  } else {
    notes.push(`no job holds session ${record.sessionId}; claude rm skipped`);
  }
  // An interrupted removal is read once more before --force (claude rm took a while,
  // and may have left the worktree it was given clean); anything but missing files
  // now, and it stays for the next run to classify.
  const changed = interrupted && fs.existsSync(worktreePath) ? changedBeforeForce(worktreePath) : null;
  if (changed && changed !== "gone") return log(`${slug}: ${notes.join("; ")}; ${changed}; cleanup next run`);
  if (fs.existsSync(worktreePath)) {
    // claude rm leaves a worktree it does not judge safe, or one it never knew.
    // A clean one was clean a moment ago; plain git worktree remove refuses if that
    // changed. An interrupted removal needs --force (plain remove refuses missing
    // files), and only that one gets it. A worktree locked with `git worktree lock`
    // would need --force twice, which the keeper never does. RM_TIMEOUT_MS, not git's
    // 30 s: deleting what is left under load is slow, and a kill halfway would leave
    // a half-deleted worktree again.
    const remove = interrupted ? ["worktree", "remove", "--force", worktreePath] : ["worktree", "remove", worktreePath];
    if (git(config.repo, remove, { allowFail: true, timeoutMs: RM_TIMEOUT_MS }) === null) {
      return log(`${slug}: ${notes.join("; ")}; git ${remove.join(" ")} refused; cleanup next run`);
    }
    notes.push(`removed worktree ${worktreePath}${interrupted ? " (--force)" : ""}`);
  }
  const { notes: branchNotes, left } = deleteBranches(slug, config.repo, branches, base);
  notes.push(...branchNotes);
  markCleaned(record, notes.join("; "), left);
}

// --- branches cleanup left -----------------------------------------------------------

// A lane archived before its PR merged (merge setting `owner`) is cleaned while its
// branch is not in origin/<base> yet; cleanup logs that once and lists the branch in
// the record's branchesLeft as {branch, reason}. Each later run checks the list: a
// branch origin/<base> now contains is deleted with `git branch -d`, a branch that is
// gone (deleted by hand) is dropped. A branch stays listed while it waits (not merged,
// or -d refuses it); its reason is logged only when it changes, so an abandoned PR
// does not repeat itself every 5 minutes.
function followBranches(records) {
  const fetched = new Map(); // one fetch per repo and base branch per run
  for (const record of records) {
    if (!isArchived(record) || !record.cleanedAt || !record.branchesLeft?.length) continue;
    if (!withinBudget()) break;
    try {
      followRecord(record, fetched);
    } catch (error) {
      log(`${record.slug}: branch check failed: ${firstLine(error.message)}`);
    }
  }
}

// One fetch of origin/<base> per repo per run: { error } is null when it worked, else
// git's first stderr line. The worktree is gone by now, so the fetch runs in the
// repo's main checkout. WHY --no-write-fetch-head: it then only updates
// refs/remotes/origin/<base>; FETCH_HEAD is what a `git pull` running in that
// checkout at the same moment merges, and must not change under it. A dry run uses
// the last fetched refs.
function fetchBase(repo, base, fetched) {
  const key = `${repo}\n${base}`;
  if (!fetched.has(key)) {
    let error = null;
    if (!DRY_RUN) {
      try {
        git(repo, ["fetch", "-q", "--no-write-fetch-head", "origin", base]);
      } catch (failure) {
        error = firstLine(String(failure.message).replace(/^git fetch .*? failed in .*?: /, ""));
      }
    }
    fetched.set(key, { key, error, logged: false });
  }
  return fetched.get(key);
}

// A failed fetch is logged when its reason differs from the one the record holds in
// branchesFetchError (so once, not every run while offline), and once per repo per
// run; a fetch that works again is logged the same way.
function noteFetch(record, fetch, repo, base) {
  const held = record.branchesFetchError ?? null;
  if (DRY_RUN || held === fetch.error) return null; // a dry run did not fetch
  if (!fetch.logged) {
    log(fetch.error
      ? `git fetch origin ${base} failed in ${repo}: ${fetch.error}; listed branches are checked once it works`
      : `git fetch origin ${base} works again in ${repo}; checking listed branches`);
    fetch.logged = true;
  }
  return { branchesFetchError: fetch.error };
}

function followRecord(record, fetched) {
  const slug = record.slug;
  let config;
  try {
    config = loadPlaybook(record.playbook);
  } catch (error) {
    return log(`${slug}: branch check skipped: ${error instanceof FlowError ? error.what : error.message}`);
  }
  const { repo, baseBranch: base } = config;
  if (!base) return log(`${slug}: branch check skipped: playbook ${record.playbook} has no baseBranch`);
  const fetch = fetchBase(repo, base, fetched);
  const fetchChange = noteFetch(record, fetch, repo, base);
  const unchanged = (current) => isArchived(current) && JSON.stringify(current.branchesLeft) === JSON.stringify(record.branchesLeft);
  if (fetch.error) {
    // Lists wait: nothing is checked on refs that may be stale.
    if (fetchChange) setRecord(slug, fetchChange, `keeper: ${slug} fetch failed`, unchanged);
    return;
  }

  const keep = [];
  const notes = [];
  // A reason is noted only when it differs from the one listed (logged earlier).
  const wait = (entry, reason, note) => {
    keep.push({ branch: entry.branch, reason });
    if (entry.reason !== reason) notes.push(note);
  };
  for (const entry of record.branchesLeft) {
    const branch = entry.branch;
    if (branch === base) {
      notes.push(`branch ${branch} is the base branch; dropped`); // never ours to delete
    } else if (!branchExists(repo, branch)) {
      notes.push(`branch ${branch} is gone; dropped`);
    } else if (!mergedInto(repo, branch, base)) {
      wait(entry, NOT_MERGED, `branch ${branch} not merged into origin/${base}; left`);
    } else if (DRY_RUN) {
      notes.push(`branch ${branch} merged into origin/${base}; would delete it`);
    } else if (git(repo, ["branch", "-d", branch], { allowFail: true }) !== null) {
      notes.push(`branch ${branch} merged into origin/${base}; deleted`);
    } else {
      // Merged, yet -d refuses: a worktree has it checked out, or it has no upstream
      // and the main checkout's HEAD is behind origin/<base>. Never forced with -D;
      // retried each run, logged once.
      wait(entry, REFUSED, `branch ${branch} merged into origin/${base}, but git branch -d refused (checked out somewhere, or the main checkout is behind); left, retried each run`);
    }
  }
  if (DRY_RUN) {
    if (notes.length > 0) log(`${slug}: ${notes.join("; ")}; would update branchesLeft`);
    return;
  }
  // Logged as done, before the record write: a branch deleted above is gone even if
  // the write fails (that run then logs "record not updated", the next one "is gone").
  if (notes.length > 0) log(`${slug}: ${notes.join("; ")}`);
  const listChanged = JSON.stringify(keep) !== JSON.stringify(record.branchesLeft);
  if (!listChanged && !fetchChange) return;
  const changes = { ...fetchChange, ...(listChanged ? { branchesLeft: keep } : {}) };
  setRecord(slug, changes, `keeper: ${slug} branches`, unchanged);
}

// --- orphans -----------------------------------------------------------------------

// No script can push to the owner's phone (checked 2026-10-26: PushNotification
// reaches the phone only from a session with Remote Control), so the alert is this
// log line, and flow tree shows ORPHAN (owner decision 2).
function alertOrphans(records) {
  for (const parent of records) {
    if (!isArchived(parent) || parent.orphanAlertedAt) continue;
    const children = records.filter((record) => record.parentSlug === parent.slug && !isArchived(record));
    if (children.length === 0 || !withinBudget()) continue;
    log(`ORPHAN ${parent.name}: ${children.map((child) => child.name).join(", ")}`);
    const wanted = (current) => isArchived(current) && !current.orphanAlertedAt;
    setRecord(parent.slug, { orphanAlertedAt: now() }, `keeper: orphan alert for ${parent.slug}`, wanted);
  }
}

// --- the update after a release ------------------------------------------------------

// flow update request (lib/keeperUpdate.mjs) leaves a request file with a release commit
// and its tag. This step pulls the clone the keeper runs from to exactly that commit and
// has the updated clone rebuild the cards. One request per run, the oldest first. It
// never goes to another commit than the request's, never merges or rebases, never moves
// backwards and uses no remote but origin.
const UPDATE_LOCK_WAIT_MS = 5_000;
// flow is bounded by its own timeouts (45 s for the lock, 30 s per git command); this
// one only keeps a broken new version from holding the keeper forever.
const FINISH_TIMEOUT_MS = 180_000;

const short = (sha) => sha.slice(0, 7);

// git's own first line, without the "git … failed in …: " lib/state.mjs puts before it.
function gitReason(error, args) {
  const prefix = `git ${args.join(" ")} failed in ${CLONE}: `;
  const message = String(error.message);
  return firstLine(message.startsWith(prefix) ? message.slice(prefix.length) : message);
}

function updateClone() {
  if (!keeperUpdateOn()) return;
  const request = readRequests().find((candidate) => candidate.status === "pending");
  if (!request || !withinBudget()) return;
  let reason;
  try {
    reason = runUpdate(request);
  } catch (error) {
    reason = firstLine(error.message);
  }
  if (!reason) return;
  const line = `update ${request.tag}: waiting: ${reason}`;
  if (DRY_RUN) return log(line); // writes nothing, so it prints the line every time
  if (line !== lastLoggedLine()) {
    log(line);
    try {
      rememberLoggedLine(line);
    } catch (error) {
      log(`update ${request.tag}: ${firstLine(error.message)}; the line above repeats every run`);
    }
  }
  if (request.waiting === reason) return;
  try {
    setWaiting(request, reason);
  } catch (error) {
    // A FlowError is the held state lock: nothing to add, the next run stores the reason.
    if (!(error instanceof FlowError)) log(`update ${request.tag}: request not updated (${firstLine(error.message)}); retried next run`);
  }
}

// Returns why the update waits, or null once it is done (or, in a dry run, described).
function runUpdate({ tag, commit, playbook }) {
  let config;
  try {
    config = loadPlaybook(playbook);
  } catch (error) {
    return `playbook ${playbook}: ${firstLine(error.message)}`;
  }
  if (!isThisClone(config.repo)) return "not this clone";
  if (notAWorktree(CLONE) === null) return `${CLONE} is a session worktree`; // null: it is a linked worktree
  const base = config.baseBranch;
  if (!base) return `playbook ${playbook}: no baseBranch`;
  const notQuiet = cloneNotQuiet(base);
  if (notQuiet) return notQuiet;
  if (DRY_RUN) {
    log(`update ${tag}: would fetch origin ${base}, check the tag on origin and pull to ${short(commit)}, then rebuild the cards`);
    return null;
  }

  const fetch = fetchBase(CLONE, base, new Map());
  if (fetch.error) return `git fetch origin ${base} failed: ${fetch.error}`;
  const tagged = tagOnOrigin(tag);
  if (tagged.error) return tagged.error;
  if (tagged.commit !== commit) return `tag ${tag} points at ${short(tagged.commit)}, not ${short(commit)}`;
  if (!isAncestor(commit, `refs/remotes/origin/${base}`)) return `commit ${short(commit)} is not on origin/${base}`;
  let pulled = null;
  if (!isAncestor(commit, "HEAD")) {
    if (!isAncestor("HEAD", commit)) return `${CLONE} has commits the release lacks`;
    const files = keeperFilesChanged(commit);
    if (files.length > 0) return `changes the keeper: ${shownKeeperFiles(files)}; the owner previews and pulls`;
    const pull = pullTo(commit, base);
    if (pull.error) return pull.error;
    pulled = `pulled ${short(pull.from)}..${short(commit)}`;
  }

  const finish = finishInClone(tag);
  if (finish.error) {
    // The clone moved, so the log says from where even though the update is not done.
    if (pulled) log(`update ${tag}: ${pulled}`);
    return `refresh failed: ${finish.error}`;
  }
  log(`update ${tag}: ${pulled ?? `already at ${short(commit)}`}; refreshed, ${finish.changed} card(s) changed${finish.changed > 0 ? `; flow update status ${tag} lists them` : ""}`);
  return null;
}

// Why the clone is not ready to be pulled: it must be on the base branch, with no
// changed tracked file. null when it is ready.
function cloneNotQuiet(base) {
  const branch = git(CLONE, ["branch", "--show-current"]).trim();
  if (branch !== base) return `on branch ${branch || "(none, detached HEAD)"}, not ${base}`;
  const entries = readStatus(CLONE, "no");
  if (entries === null) return `git status failed in ${CLONE}`;
  return entries.length > 0 ? `uncommitted: ${shownPaths(entries)}` : null;
}

// The commit the tag points at on origin. An annotated tag has two lines there: the tag
// object and, with ^{}, the commit it stands for.
function tagOnOrigin(tag) {
  const ref = `refs/tags/${tag}`;
  const args = ["ls-remote", "--tags", "origin", ref, `${ref}^{}`];
  let lines;
  try {
    lines = git(CLONE, args).split("\n").filter(Boolean).map((line) => line.split("\t"));
  } catch (error) {
    return { error: `git ls-remote origin failed: ${gitReason(error, args)}` };
  }
  const shaOf = (name) => lines.find(([, found]) => found === name)?.[0];
  const commit = shaOf(`${ref}^{}`) ?? shaOf(ref);
  return commit ? { commit } : { error: `tag ${tag} is not on origin` };
}

// The pull itself, under flow's state lock, so that no flow command runs half on old and
// half on new files. The clone is read once more under the lock: the fetch before it may
// have taken a while, and a branch switched meanwhile must not be moved.
function pullTo(commit, base) {
  let release;
  try {
    release = acquireLock(stateDir(), { command: "keeper: update", waitMs: UPDATE_LOCK_WAIT_MS });
  } catch (error) {
    return { error: firstLine(error.message) };
  }
  try {
    const notQuiet = cloneNotQuiet(base);
    if (notQuiet) return { error: notQuiet };
    const head = () => git(CLONE, ["rev-parse", "HEAD"]).trim();
    const from = head();
    const args = ["merge", "-q", "--ff-only", commit];
    try {
      // RM_TIMEOUT_MS, not git's 30 s: a kill halfway would leave the live clone with
      // half of the new files.
      git(CLONE, args, { timeoutMs: RM_TIMEOUT_MS });
    } catch (error) {
      return { error: `merge refused: ${gitReason(error, args)}` };
    }
    const at = head();
    return at === commit ? { from } : { error: `merge refused: HEAD is at ${short(at)}, not ${short(commit)}` };
  } finally {
    release();
  }
}

// A new process of the updated clone: this one still runs the code from before the pull.
// SIGKILL, because flow ignores SIGTERM.
function finishInClone(tag) {
  try {
    execFileSync(process.execPath, [path.join(CLONE, "bin", "flow.mjs"), "update", "finish", tag], {
      cwd: CLONE,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: FINISH_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
  } catch (error) {
    return { error: firstLine(error.stderr ?? "") || firstLine(error.message) };
  }
  const done = readRequests().find((request) => request.tag === tag && request.status === "done");
  return done ? { changed: done.tell.length } : { error: "flow update finish left the request open" };
}

// --- the run -----------------------------------------------------------------------

let budgetLogged = false;

// Checked before every step that can take seconds (record writes, stops, resumes, cleanups).
function withinBudget() {
  if (Date.now() < RUN_DEADLINE) return true;
  if (!budgetLogged) log(`run budget of ${Math.round(RUN_BUDGET_MS / 1000)} s used up; the rest waits for the next run`);
  budgetLogged = true;
  return false;
}

function readRosterOrNull() {
  try {
    return readRoster();
  } catch (error) {
    log(`${firstLine(error.message)}; no session is started or cleaned this run`);
    return null;
  }
}

function run() {
  const { sessions, malformed } = listBackgroundSessions();
  for (const id of malformed) log(`${id}: claude agents lists it without a session id; left alone`);
  const roster = readRosterOrNull();
  const recordOf = new Map(loadRecords().filter((record) => record.sessionId).map((record) => [record.sessionId, record]));
  const decisions = [];
  for (const session of sessions) {
    try {
      const decision = decide(session, recordOf.get(session.sessionId), roster);
      if (decision) decisions.push(decision);
    } catch (error) {
      log(`${session.id} (${session.name}): failed: ${firstLine(error.message)}; left alone`);
    }
  }

  // A 4090 notice archives the record first, so pins, cleanup and orphans see it.
  for (const d of decisions) {
    if (d.via !== "4090" || !d.record || isArchived(d.record) || !withinBudget()) continue;
    log(`${d.label}: archived in the app; record ${d.record.slug} set to archived`);
    setRecord(d.record.slug, { status: "archived" }, `keeper: ${d.record.slug} archived in the app (4090)`, (current) => !isArchived(current));
  }
  // Read the records again: a 4090 write, or flow archive meanwhile, archives a session.
  let records = DRY_RUN ? [...recordOf.values()] : loadRecords();
  for (const d of decisions) {
    if (!d.record) continue;
    const current = records.find((record) => record.slug === d.record.slug) ?? d.record;
    d.record = d.via === "4090" ? { ...current, status: "archived" } : current;
    if (isArchived(d.record) && d.status === "active") Object.assign(d, { status: "archived", via: "record" });
  }
  records = records.map((record) => decisions.find((d) => d.record?.slug === record.slug)?.record ?? record);

  updateAllPins(decisions, records);

  for (const d of decisions) {
    if (!withinBudget()) break;
    try {
      act(d);
    } catch (error) {
      log(`${d.label}: failed: ${firstLine(error.message)}`);
    }
  }

  // Without the roster no process can be called gone (logged in readRosterOrNull).
  for (const record of roster === null ? [] : records) {
    if (!isArchived(record) || record.cleanedAt) continue;
    if (!withinBudget()) break;
    const mine = sessions.filter((candidate) => candidate.sessionId === record.sessionId);
    if (mine.some((session) => pidRunning(session.pid) || heldByService(roster, session.id))) {
      // Stopped this run, or still shutting down: clean up once it is gone.
      log(`${record.slug}: archived, its process still runs; cleanup next run`);
      continue;
    }
    try {
      cleanup(record, sessions);
    } catch (error) {
      log(`${record.slug}: cleanup failed: ${firstLine(error.message)}`);
    }
  }
  // `records` was read before this run's cleanups, so a record cleaned just now is
  // followed from the next run on (its branches were checked a moment ago).
  followBranches(records);

  alertOrphans(DRY_RUN ? records : loadRecords());
  updateClone();
}

// --- LaunchAgent -------------------------------------------------------------------

// The plist points launchd at this checkout's keeper.
function refuseWorktree() {
  refuseWorktreeCheckout(REPO, (main) => {
    // The fix keeps --replace: without it the owner would get the plain install and leave
    // the old keeper running next to the new one.
    const old = ARGS.includes("--install") ? replacedLabel() : null;
    const flags = ARGS.includes("--install") ? `--install${old ? ` --replace ${old}` : ""}` : "--plist";
    return `node ${quote(path.join(main, "keeper", "flow-keeper.mjs"))} ${flags}   (from the main checkout ${main})`;
  });
}

function plist() {
  refuseWorktree();
  const values = {
    home: os.homedir(),
    repo: fs.realpathSync(REPO),
    // PATH's node first: process.execPath is Homebrew's versioned Cellar path, which
    // an upgrade deletes.
    node: onPath("node") ?? process.execPath,
    claude: absoluteBin(claudeBin(), "claude"),
    git: absoluteBin(process.env.FLOW_GIT || "git", "git"),
  };
  const escaped = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, xmlEscape(value)]));
  const template = fs.readFileSync(path.join(REPO, "keeper", `${LABEL}.plist.template`), "utf8");
  return render(template, escaped, `keeper/${LABEL}.plist.template`);
}

// The label after --replace, or null without --replace. WHY so strict: the value is
// pasted unquoted into launchctl lines the owner runs, so only a plain launchd label
// gets through; a missing value, a flag or anything with a space, quote or slash is
// refused.
function replacedLabel() {
  const fix = "node keeper/flow-keeper.mjs --install --replace com.example.old";
  // WHY refuse `--replace=<label>` instead of ignoring it: ignored, it would print the
  // plain install, and the owner would end up with two keepers running.
  if (ARGS.some((arg) => arg.startsWith("--replace="))) throw new FlowError("--replace needs a label as the next argument, not after =", fix);
  const at = ARGS.indexOf("--replace");
  if (at === -1) return null;
  const value = ARGS[at + 1];
  if (value === undefined || value.startsWith("-")) throw new FlowError("--replace needs a label", fix);
  if (!/^[A-Za-z0-9._-]+$/.test(value)) throw new FlowError(`--replace needs a label; ${JSON.stringify(value)} is not one`, fix);
  if (value === LABEL) throw new FlowError(`--replace needs the old label; ${LABEL} is the flow keeper's own`, fix);
  return value;
}

// Prints, never runs: launchd changes are the owner's to run, in their own terminal.
function install() {
  const old = replacedLabel();
  plist(); // fails here, not in the owner's terminal, when node, claude or git is missing
  const agents = path.join(os.homedir(), "Library", "LaunchAgents");
  const target = path.join(agents, `${LABEL}.plist`);
  const domain = `gui/${process.getuid()}`;
  const self = path.join(fs.realpathSync(REPO), "keeper", "flow-keeper.mjs");
  const lines = [
    "Nothing was installed; run these yourself.",
    "",
    old
      ? `Switch from ${old} to the flow keeper (writes the plist, turns ${old} off for good, starts the flow keeper):`
      : "Install the flow keeper (writes the plist, starts it):",
    "",
    `${quote(onPath("node") ?? process.execPath)} ${quote(self)} --plist > ${quote(target)}`,
    // WHY disable as well as bootout: the old plist stays in LaunchAgents, and launchd
    // would load it again at the next login, next to the flow keeper.
    ...(old ? [`launchctl bootout ${domain}/${old}`, `launchctl disable ${domain}/${old}`] : []),
    `launchctl enable ${domain}/${LABEL}`,
    `launchctl bootstrap ${domain} ${quote(target)}`,
    "",
    "Check it ran (state, last exit code, log):",
    "",
    `launchctl print ${domain}/${LABEL}`,
    `tail -n 40 ${quote(path.join(os.homedir(), "Library", "Logs", "flow-keeper.log"))}`,
    "",
    old ? `Back to ${old}:` : "Turn the flow keeper off again:",
    "",
    `launchctl bootout ${domain}/${LABEL}`,
    // WHY disable: its plist stays in LaunchAgents, and launchd would load it again at
    // the next login.
    `launchctl disable ${domain}/${LABEL}`,
    ...(old ? [`launchctl enable ${domain}/${old}`, `launchctl bootstrap ${domain} ${quote(path.join(agents, `${old}.plist`))}`] : []),
  ];
  console.log(lines.join("\n"));
}

// --- entry ---------------------------------------------------------------------------

try {
  if (ARGS.includes("--plist")) process.stdout.write(plist());
  else if (ARGS.includes("--install")) install();
  else if (ENV_ERRORS.length > 0) {
    for (const message of ENV_ERRORS) log(message);
    process.exitCode = 2;
  } else run();
} catch (error) {
  if (ARGS.includes("--plist") || ARGS.includes("--install")) {
    process.stderr.write(`flow-keeper: ${error instanceof FlowError ? `${error.what}\nfix: ${error.fix}` : error.message}\n`);
  } else {
    log(`keeper run failed: ${firstLine(error.message)}`);
  }
  process.exitCode = 1;
}
