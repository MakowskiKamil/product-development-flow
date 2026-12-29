// flow update: the update of the clone flow runs from, after a release made on this Mac.
// The releasing session asks for it (request), the keeper pulls the clone to the release
// commit (the last step of keeper/flow-keeper.mjs) and starts `flow update finish` from
// the updated clone, so the cards are rebuilt by the new code. The session then reads
// the names to tell with status. Off unless the owner turned it on.
// (lib/update.mjs is something else: flow set and flow archive.)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rebuildCards } from "./cards.mjs";
import { fail } from "./fail.mjs";
import { checkId } from "./ids.mjs";
import { loadPlaybook } from "./playbook.mjs";
import { isLive, listRecords } from "./records.mjs";
import { STATE_CONFIG, git, now, readJson, readLocked, stateConfig, stateConfigLoose, stateDir, transact } from "./state.mjs";

// The checkout this file sits in. WHY no environment variable for it: it would decide
// which checkout gets pulled.
export const CLONE = fs.realpathSync(path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));

// What a new keeper consists of besides keeper/: every lib file keeper/flow-keeper.mjs
// loads, directly or through another one. A release that changes one of them is pulled
// by the owner, who previews the new keeper first. test/flow-update.test.mjs walks the
// imports and fails when a file is missing here.
export const KEEPER_LIB_FILES = [
  "lib/cards.mjs",
  "lib/claudeJobs.mjs",
  "lib/fail.mjs",
  "lib/ids.mjs",
  "lib/keeperUpdate.mjs",
  "lib/launchd.mjs",
  "lib/playbook.mjs",
  "lib/records.mjs",
  "lib/state.mjs",
];

const SWITCH = "keeperUpdate";
const COMMIT = /^[0-9a-f]{40}$/;
// No leading "." or "-": git takes no such tag name.
const TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const requestPath = (tag) => `updates/${tag}.json`;

// --- the clone --------------------------------------------------------------------

// By device and inode, not by path text: macOS paths may differ in letter case.
export function isThisClone(repo) {
  const [a, b] = [fs.statSync(repo), fs.statSync(CLONE)];
  return a.dev === b.dev && a.ino === b.ino;
}

export function isAncestor(ancestor, descendant) {
  return git(CLONE, ["merge-base", "--is-ancestor", ancestor, descendant], { allowFail: true }) !== null;
}

// The keeper files a pull to this commit would change. --no-renames: a keeper file moved
// elsewhere would otherwise show under its new name only.
export function keeperFilesChanged(commit) {
  const files = git(CLONE, ["diff", "--name-only", "--no-renames", "-z", "HEAD", commit]).split("\0");
  return files.filter((file) => file.startsWith("keeper/") || KEEPER_LIB_FILES.includes(file));
}

// Up to three names for a message, then how many more there are.
export function shownKeeperFiles(files) {
  return (files.length > 3 ? [...files.slice(0, 3), `… ${files.length - 3} more`] : files).join(", ");
}

// --- the switch -------------------------------------------------------------------

// Anything but true is off, a config.json that is not valid JSON included.
export function keeperUpdateOn() {
  return stateConfigLoose().config?.[SWITCH] === true;
}

export function setKeeperUpdate(on) {
  const word = on ? "on" : "off";
  transact(`flow update ${word}`, (ctx) => {
    const config = { ...stateConfig() }; // refuses a broken file instead of replacing it
    if (on ? config[SWITCH] === true : !Object.hasOwn(config, SWITCH)) return;
    if (on) config[SWITCH] = true;
    else delete config[SWITCH];
    ctx.writeJson(STATE_CONFIG, config);
    ctx.commit(`keeper update: ${word}`);
  });
}

// --- the requests -----------------------------------------------------------------

// Checked again on reading: the file may have been edited by hand, and its commit and
// tag go to git.
function isRequest(value) {
  if (!COMMIT.test(value?.commit) || !TAG.test(value.tag) || typeof value.playbook !== "string") return false;
  return value.status === "pending" || (value.status === "done" && typeof value.doneAt === "string" && Array.isArray(value.tell));
}

// Every request, oldest first. Without the lock (the keeper's dry run takes none): each
// file is written by temp file + rename, so a read never sees half a file. A file that
// is no request is left out; `flow update status <tag>` says what is wrong with it.
export function readRequests() {
  const dir = path.join(stateDir(), "updates");
  if (!fs.existsSync(dir)) return [];
  const requests = [];
  for (const file of fs.readdirSync(dir).sort()) {
    try {
      const request = readJson(path.join(dir, file));
      if (isRequest(request) && file === `${request.tag}.json`) requests.push(request);
    } catch {
      // not JSON (or a write's temp file, gone again)
    }
  }
  return requests.sort((a, b) => String(a.requestedAt).localeCompare(String(b.requestedAt)));
}

function findRequest(ctx, tag) {
  if (!TAG.test(tag) || !ctx.exists(requestPath(tag))) fail(`no update request ${JSON.stringify(tag)}`, "flow update status lists the requests");
  const request = ctx.readJson(requestPath(tag));
  if (!isRequest(request)) fail(`${ctx.path(requestPath(tag))} is not an update request`, "restore the file from the state dir's git history, or delete it and request the update again");
  return request;
}

function refuseOtherRepo(request) {
  if (isThisClone(loadPlaybook(request.playbook).repo)) return;
  fail(`project ${request.project}'s repo is not the clone flow runs from`, "only a release of that clone is pulled by the keeper");
}

// flow update request: writes the request, or refuses and writes nothing. Returns
// { request, existed }; existed: the same request was there already.
export function requestUpdate(project, { commit, tag }) {
  return transact(`flow update request ${project}`, (ctx) => {
    if (!keeperUpdateOn()) fail("keeper update is off", "the pull and flow refresh all are the owner's (README: Updating); flow update on turns it on");
    checkId("project", project);
    const projectFile = `projects/${project}/project.json`;
    if (!ctx.exists(projectFile)) fail(`project ${project} does not exist`, "flow tree --all lists every project");
    const request = { tag, commit, project, playbook: ctx.readJson(projectFile).playbook, requestedAt: now(), status: "pending" };
    refuseOtherRepo(request);
    if (!COMMIT.test(commit)) fail(`--commit ${JSON.stringify(commit)} is not a full commit id`, "give all 40 hex characters: git rev-parse <commit>");
    if (!TAG.test(tag)) fail(`--tag ${JSON.stringify(tag)} is not a tag name flow takes`, "use letters, digits, '.', '_' and '-', starting with a letter, a digit or '_'");
    if (git(CLONE, ["cat-file", "-e", `${commit}^{commit}`], { allowFail: true }) === null) {
      fail(`commit ${commit} is unknown in ${CLONE}`, "git fetch origin in your worktree, then again");
    }
    if (ctx.exists(requestPath(tag))) {
      const existing = findRequest(ctx, tag);
      if (existing.commit !== commit) fail(`update ${tag} is already requested for commit ${existing.commit}, not ${commit}`, `a tag names one commit; flow update status ${tag} shows that request`);
      return { request: existing, existed: true };
    }
    // Once the clone has the commit (the owner pulled it), only the cards are left to do.
    const files = isAncestor(commit, "HEAD") ? [] : keeperFilesChanged(commit);
    if (files.length) fail(`release ${tag} changes the keeper: ${shownKeeperFiles(files)}`, "the owner previews and pulls (README: Keeper), then run flow update request again");
    ctx.writeJson(requestPath(tag), request);
    ctx.commit(`update ${tag}: requested`);
    return { request, existed: false };
  });
}

// One line: pending, waiting with the keeper's reason, or done.
export function statusLine(request) {
  if (request.status === "done") return `${request.tag}: done ${request.doneAt}, ${request.tell.length} card(s) changed`;
  return `${request.tag}: ${request.waiting ? `waiting: ${request.waiting}` : "pending"}`;
}

export function requestStatus(tag) {
  return readLocked("flow update status", (ctx) => findRequest(ctx, tag));
}

// Without a tag: { on, requests } with every open request and the newest done one.
export function updateStatus() {
  return readLocked("flow update status", () => {
    const requests = readRequests();
    const newestDone = requests.filter((request) => request.status === "done").sort((a, b) => a.doneAt.localeCompare(b.doneAt)).at(-1);
    return { on: keeperUpdateOn(), requests: requests.filter((request) => request.status !== "done" || request === newestDone) };
  });
}

// Why a request waits, for flow update status. Only while it is still the pending request
// the keeper looked at. One try for the lock, no waiting: the reason may be that very
// lock, and the next run tries again.
export function setWaiting(request, reason) {
  const store = (ctx) => {
    if (!ctx.exists(requestPath(request.tag))) return;
    const current = ctx.readJson(requestPath(request.tag));
    if (current.status !== "pending" || current.commit !== request.commit) return;
    ctx.writeJson(requestPath(request.tag), { ...current, waiting: reason });
    ctx.commit(`keeper: update ${request.tag} waiting`);
  };
  transact(`keeper: update ${request.tag}`, store, { waitMs: 0 });
}

// The waiting line the keeper logged last, so that it logs a line once and not every 5
// minutes. WHY next to the state dir and not in the request: a write there needs the
// state lock, and a held lock is itself a reason to wait. Only the keeper writes this
// file, and launchd never runs two keepers at once.
const loggedLineFile = () => path.join(path.dirname(stateDir()), "keeper-update.txt");

export function lastLoggedLine() {
  try {
    return fs.readFileSync(loggedLineFile(), "utf8").trimEnd();
  } catch {
    return null; // nothing logged yet, or unreadable: the line is logged (again)
  }
}

export function rememberLoggedLine(line) {
  fs.writeFileSync(loggedLineFile(), `${line}\n`);
}

// flow update finish, started by the keeper from the updated clone: rebuilds every live
// card and closes the request in one transaction, so a rebuild that fails leaves the
// request pending. The clone check keeps a flow run from a session worktree from
// rebuilding the cards out of that worktree's briefs.
export function finishUpdate(tag) {
  return transact(`flow update finish ${tag}`, (ctx) => {
    const { waiting, ...request } = findRequest(ctx, tag);
    if (request.status !== "pending") fail(`update ${tag} is already ${request.status}`, `flow update status ${tag}`);
    refuseOtherRepo(request);
    if (!isAncestor(request.commit, "HEAD")) fail(`${CLONE} does not hold commit ${request.commit}`, "the keeper pulls it first, on its next run");
    const tell = rebuildCards(ctx, listRecords(ctx).filter(isLive));
    const done = { ...request, status: "done", doneAt: now(), tell };
    ctx.writeJson(requestPath(tag), done);
    ctx.commit(`update ${tag}: done, ${tell.length} card(s) changed`);
    return done;
  });
}
