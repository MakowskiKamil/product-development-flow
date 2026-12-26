// How the snapshot gets from the Mac to a hosted dashboard. The Mac always calls the
// host, never the other way round.
//   readPushSettings  the Mac's settings file, checked
//   writePushConfig   flow dashboard push-config: writes that file with a new token
//   createPusher      the Mac's side: the tree when the host lacks it, else a heartbeat
//   createReceiver    the host's side: POST /api/push
//
// The token never goes into the state dir, an argument or a log line. It is printed once,
// by push-config, and only to a terminal.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fail } from "../fail.mjs";
import { stateDir } from "../state.mjs";
import { addressOf, createLimiter, fetchFailure, sameSecret, sendJson } from "./http.mjs";
import { FORMAT } from "./snapshot.mjs";

export const TOKEN_VARIABLE = "FLOW_DASHBOARD_PUSH_TOKEN";
export const PUSH_ROUTE = "/api/push";
const HEARTBEAT_MS = 30_000;
// push() is called every 5 s: a little under 30 s, or a call that comes a few
// milliseconds early would make it 35.
const DUE_MS = HEARTBEAT_MS - 2_000;
const ANSWER_MS = 10_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_WRONG_TOKENS = 10;

// --- the settings file ------------------------------------------------------------------

// Next to the state dir: a trial server on another state dir finds no settings there, so
// it never replaces the real tree on the host. No test can reach the real file either:
// under node --test stateDir() refuses to fall back to the home folder.
export function settingsFile() {
  return path.resolve(process.env.FLOW_DASHBOARD_CONFIG || path.join(path.dirname(stateDir()), "dashboard.json"));
}

// Long enough that nobody guesses it, and fit to be sent in a header.
export function tokenProblem(value) {
  return typeof value === "string" && /^[\x21-\x7e]{32,}$/.test(value) ? null : "is not 32 or more letters, digits and signs without a space";
}

// https, because the token travels with every request. http stays possible on this
// machine, where nothing is on the way.
function isPushAddress(text) {
  const url = URL.canParse(text) ? new URL(text) : null;
  if (!url || url.username || url.password) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost");
}

// { pushUrl, pushToken }, or null without a file: then nothing is pushed.
export function readPushSettings(file = settingsFile()) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    fail(`${file} cannot be read (${error.code})`, `chmod 600 ${file}`);
  }
  let settings;
  try {
    if (fs.fstatSync(fd).mode & 0o077) fail(`${file} holds a secret and other users can open it`, `chmod 600 ${file}`);
    settings = parseSettings(fs.readFileSync(fd, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
  const again = `move ${file} away and run flow dashboard push-config <url>`;
  if (!settings) fail(`${file} is not a JSON object`, again);
  if (!isPushAddress(settings.pushUrl)) fail(`pushUrl in ${file} is not an https address`, "use https (http only for localhost)");
  const problem = tokenProblem(settings.pushToken);
  if (problem) fail(`pushToken in ${file} ${problem}`, again);
  return { pushUrl: settings.pushUrl, pushToken: settings.pushToken };
}

function parseSettings(text) {
  try {
    const value = JSON.parse(text);
    return typeof value === "object" ? value : null;
  } catch {
    return null; // the parser's message quotes the text, which may be the token
  }
}

// Writes the file and returns the lines to print. isTerminal: whether a person reads
// them. WHY it matters: what a session prints stays in its transcript for good.
export function writePushConfig(address, { isTerminal, file = settingsFile() }) {
  if (!isTerminal) fail("push-config prints a secret, so it only runs in a terminal", "run it yourself in a terminal, not through a session or a pipe");
  const url = isPushAddress(address) ? new URL(address) : null;
  if (!url || url.pathname !== "/" || url.search || url.hash) {
    fail(`${JSON.stringify(address)} is not the address of a hosted dashboard`, "give its https address without a path, e.g. https://sessions.example.com");
  }
  const pushUrl = `${url.origin}${PUSH_ROUTE}`;
  const pushToken = randomBytes(32).toString("base64url");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, `${JSON.stringify({ pushUrl, pushToken }, null, 2)}\n`, { flag: "wx", mode: 0o600 }); // wx: never over a file
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    fail(`${file} already exists`, "move it away first; the host then needs the new token too");
  }
  return [
    `wrote ${file}, which only you can read`,
    "set this variable on the host; the token is not shown again:",
    `  ${TOKEN_VARIABLE}=${pushToken}`,
    "then restart flow dashboard on this Mac",
  ];
}

// --- the Mac's side ---------------------------------------------------------------------

// Returns push(), to be called every few seconds and after each build: it sends what is
// due, one request at a time, and never throws.
export function createPusher({ store, settings, fetch = globalThis.fetch, now = Date.now, log = console.log }) {
  let isBusy = false;
  let have; // the hash the host named last
  let sentAt = -Infinity;
  let sentHash = null;
  let outcome = null;

  // Logged only when it changes: a host that is down for a night is one line.
  function report(line) {
    if (line !== outcome) log(`push: ${line}`);
    outcome = line;
  }

  // Sends the tree, or only its hash. Returns null when it worked, else why not.
  async function post(snapshot, withTree) {
    const { format, generatedAt, hash, tree } = snapshot;
    let response;
    try {
      response = await fetch(settings.pushUrl, {
        method: "POST",
        headers: { "Authorization": `Bearer ${settings.pushToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(withTree ? { format, generatedAt, hash, tree } : { format, generatedAt, hash }),
        redirect: "manual", // not followed: the token goes to the configured address and nowhere else
        signal: AbortSignal.timeout(ANSWER_MS),
      });
    } catch (error) {
      return `failed, ${fetchFailure(error)}`;
    }
    const answer = await response.json().catch(() => null);
    if (response.status === 401) return `failed, the host does not know this token (${TOKEN_VARIABLE} there)`;
    if (response.status === 409) return `failed, the host reads format ${Number(answer?.format)} and this flow sends ${format}: update the older one`;
    if (response.status >= 300 && response.status < 400) return `failed, the host redirects to another address (${response.status})`;
    if (!response.ok || answer?.ok !== true) return `failed, the host answered ${response.status}`;
    have = answer.have;
    return null;
  }

  return async function push() {
    const current = store.current();
    // A failing build sends nothing: a heartbeat would make old data look fresh.
    if (isBusy || !current || store.status().error) return;
    if (current.hash === sentHash && now() - sentAt < DUE_MS) return;
    isBusy = true;
    sentAt = now();
    sentHash = current.hash;
    try {
      const snapshot = JSON.parse(current.body);
      const withTree = have !== current.hash;
      let problem = await post(snapshot, withTree);
      // The host has restarted since and holds nothing: send the tree at once.
      if (!problem && !withTree && have !== current.hash) problem = await post(snapshot, true);
      report(problem ?? "ok");
    } finally {
      isBusy = false;
    }
  };
}

// --- the host's side --------------------------------------------------------------------

const KINDS = ["initiative", "project", "issue", "step"];
const STATUSES = ["Planned", "In progress", "Done"];

// The shape the page can draw: the four levels of the hierarchy and nothing deeper.
function isTree(nodes, depth = 0) {
  return (
    Array.isArray(nodes) &&
    (depth < KINDS.length || nodes.length === 0) &&
    nodes.every((node) => KINDS.includes(node?.kind) && typeof node.id === "string" && typeof node.title === "string" && STATUSES.includes(node.status) && isTree(node.children, depth + 1))
  );
}

function isPush(value) {
  return typeof value.generatedAt === "string" && typeof value.hash === "string" && /^[0-9a-f]{64}$/.test(value.hash) && (value.tree === undefined || isTree(value.tree));
}

// The body as text, or null when it is over the limit. It is read to its end either way:
// answering earlier would cut the connection before the sender has read the answer.
async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    else chunks.length = 0;
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString("utf8");
}

function parseBody(text) {
  try {
    const value = JSON.parse(text);
    return typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

// Returns receive(request, response): takes a snapshot or a heartbeat into the store.
export function createReceiver({ store, token, now = Date.now }) {
  const wrongTokens = createLimiter({ max: MAX_WRONG_TOKENS, now });
  return async function receive(request, response) {
    if (!sameSecret(request.headers.authorization, `Bearer ${token}`)) {
      // Only wrong tokens count, and the right one always passes: else anyone could shut
      // the Mac out by guessing under its address.
      if (wrongTokens.hit(addressOf(request))) return sendJson(response, 429, { error: "too many wrong tokens, try again in a minute" });
      return sendJson(response, 401, { error: "wrong token" });
    }
    const text = await readBody(request);
    if (text === null) return sendJson(response, 413, { error: "larger than 8 MiB" });
    const value = parseBody(text);
    if (!value) return sendJson(response, 400, { error: "not a JSON object" });
    if (value.format !== FORMAT) return sendJson(response, 409, { error: "another format", format: FORMAT });
    if (!isPush(value)) return sendJson(response, 400, { error: "not a snapshot" });

    const { format, generatedAt, hash, tree } = value;
    if (tree) store.put({ format, generatedAt, hash, tree });
    else if (store.current()?.hash === hash) store.renew();
    return sendJson(response, 200, { ok: true, have: store.current()?.hash ?? null });
  };
}
