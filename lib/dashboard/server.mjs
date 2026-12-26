// flow dashboard: a small HTTP server for the page in dashboard/ and the snapshot it
// shows. Read only: no route changes a session or the state dir.
// The parts, each usable on its own by the tests:
//   createStore    the last good snapshot, in memory
//   createLoop     when to build a new snapshot
//   runSnapshot    builds one, in a child process
//   createHandler  the routes
//   startDashboard the local server: it builds its own snapshots, and pushes them to a
//                  hosted one when the Mac has push settings (push.mjs)
//   startHosted    the same page on a host: a snapshot only comes in by push, and
//                  everything is behind the sign-in (auth.mjs)

import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FlowError, fail } from "../fail.mjs";
import { changeMarker } from "../state.mjs";
import { createSignIn, readSignIn, variableProblems } from "./auth.mjs";
import { HEADERS, HTML, JSON_TYPE, TEXT, send, sendJson } from "./http.mjs";
import { PUSH_ROUTE, TOKEN_VARIABLE, createPusher, createReceiver, readPushSettings, tokenProblem } from "./push.mjs";
import { FORMAT } from "./snapshot.mjs";

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const DEFAULT_PORT = 4680;
const TICK_MS = 5_000;
// Without a change a build still runs once a minute: it catches what makes no commit
// (a file edited by hand) and keeps "Updated … ago" honest.
const REBUILD_MS = 60_000;
const NO_MARKER_MS = 30_000;
const BUILD_TIMEOUT_MS = 60_000;
const BUILD_MAX_BYTES = 16 * 1024 * 1024;

// --- the snapshot store -----------------------------------------------------------------

export function createStore({ now = Date.now } = {}) {
  let current = null; // { hash, body }
  let updatedAt = null;
  let error = null;
  return {
    // A good snapshot: replaces the last one, renews the age, clears the error.
    put(snapshot) {
      // Serialized once here, not per request.
      if (current?.hash !== snapshot.hash) current = { hash: snapshot.hash, body: JSON.stringify(snapshot) };
      updatedAt = now();
      error = null;
    },
    // A failed build: the last good snapshot stays.
    fail(line) {
      error = line;
    },
    // The same snapshot, reported again.
    renew() {
      updatedAt = now();
    },
    current: () => current,
    updatedAt: () => updatedAt,
    status: () => ({
      format: FORMAT,
      hash: current?.hash ?? null,
      ageMs: updatedAt === null ? null : now() - updatedAt,
      ...(error ? { error } : {}),
    }),
  };
}

// --- building ---------------------------------------------------------------------------

// Returns tick(), which starts a build when one is due and never two at once.
// marker: a value that differs after a change, null when there is none to read.
// build: resolves to a snapshot, or rejects with an error whose message is one line.
export function createLoop({ store, marker, build, now = Date.now }) {
  let building = false;
  let startedAt = null;
  let startMarker = null;

  function due(at, current) {
    if (startedAt === null) return true;
    if (store.updatedAt() === null || at - store.updatedAt() >= REBUILD_MS) return true;
    if (current === null) return at - startedAt >= NO_MARKER_MS;
    return current !== startMarker;
  }

  return async function tick() {
    if (building) return;
    // Read before the build starts: a change during the build must start another one.
    const current = marker();
    if (!due(now(), current)) return;
    building = true;
    startedAt = now();
    startMarker = current;
    try {
      store.put(await build());
    } catch (error) {
      store.fail(error.message);
    } finally {
      building = false;
    }
  };
}

// WHY a child process: reading the state dir waits for its lock with a synchronous sleep
// of up to 45 s, which would freeze every request of this server meanwhile.
// WHY SIGKILL: flow ignores the softer signals (see the end of bin/flow.mjs).
export function runSnapshot({ flow = path.join(REPO, "bin", "flow.mjs"), env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const options = { env, encoding: "utf8", timeout: BUILD_TIMEOUT_MS, maxBuffer: BUILD_MAX_BYTES, killSignal: "SIGKILL" };
    execFile(process.execPath, [flow, "dashboard", "snapshot"], options, (error, stdout, stderr) => {
      try {
        if (error) throw new Error(buildError(error, stderr));
        resolve(readSnapshot(stdout));
      } catch (problem) {
        reject(problem);
      }
    });
  });
}

function buildError(error, stderr) {
  if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "the snapshot is larger than 16 MiB";
  const first = stderr.trim().split("\n")[0];
  if (first) return first;
  if (error.killed) return `the snapshot took longer than ${BUILD_TIMEOUT_MS / 1000} s`;
  return error.message.split("\n")[0];
}

function readSnapshot(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("the snapshot is not valid JSON");
  }
  // After a pull this server may be older than the snapshot command it runs.
  if (value?.format !== FORMAT) throw new Error(`the snapshot has format ${value?.format}, this server reads ${FORMAT}: restart flow dashboard`);
  if (typeof value.hash !== "string" || !Array.isArray(value.tree)) throw new Error("the snapshot has no hash or no tree");
  return value;
}

// --- the routes -------------------------------------------------------------------------

const PAGE_FILES = {
  "/": ["index.html", HTML],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/view.mjs": ["view.mjs", "text/javascript; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
};

// Read once at start and served by exact name, so no request can name another file.
export function loadPage(dir = path.join(REPO, "dashboard")) {
  return new Map(Object.entries(PAGE_FILES).map(([route, [name, type]]) => [route, { type, body: fs.readFileSync(path.join(dir, name)) }]));
}

function loadLogin(dir = path.join(REPO, "dashboard")) {
  return fs.readFileSync(path.join(dir, "login.html"), "utf8");
}

// A page on another site can point its own name at 127.0.0.1 and read the answers as if
// they were its own. Its requests still carry that name in Host.
function isLocalHost(host, port) {
  return ["localhost", "127.0.0.1", "[::1]"].some((name) => String(host).toLowerCase() === `${name}:${port}`);
}

// Whether a Host header carries this name, with any port or none.
function hasName(host, name) {
  return name !== null && String(host).toLowerCase().replace(/:\d+$/, "") === name;
}

// A browser says where a request comes from; other programs do not send the header.
function isFromAnotherSite(request) {
  return !["same-origin", "none", undefined].includes(request.headers["sec-fetch-site"]);
}

// mode "local": answers only requests addressed to this machine, or to hostName, the name
// of a tunnel in front of it. mode "hosted": any Host, and the status says so, which lets
// the page name what it waits for.
// wall: the sign-in. An async (request, response, route) that returns true when it has
// answered the request itself; everything but /healthz and the push is behind it.
// receive: takes a push. An async (request, response) with a check of its own, the token.
export function createHandler({ store, page, mode = "local", hostName = null, wall = null, receive = null, log = console.log }) {
  // The only two routes that take a POST. Neither exists without its part.
  const posts = new Map([...(receive ? [[PUSH_ROUTE, receive]] : []), ...(wall ? [["/auth/logout", wall]] : [])]);

  async function answer(request, response) {
    const { host } = request.headers;
    if (mode === "local" && !isLocalHost(host, request.socket.localPort) && !hasName(host, hostName)) return send(response, 403, TEXT, "forbidden\n");
    // The raw path, never a parsed URL: parsing would turn /../app.js into /app.js.
    const route = request.url.split("?", 1)[0];
    if (request.method === "POST" && isFromAnotherSite(request)) return send(response, 403, TEXT, "forbidden\n");
    if (request.method === "POST" && posts.has(route)) return posts.get(route)(request, response, route);
    if (request.method !== "GET") return send(response, 405, TEXT, "method not allowed\n", { Allow: posts.has(route) ? "POST" : "GET" });
    if (route === "/healthz") return send(response, 200, TEXT, "ok");
    if (wall && (await wall(request, response, route))) return;

    if (posts.has(route)) return send(response, 405, TEXT, "method not allowed\n", { Allow: "POST" });
    if (route === "/api/status") return sendJson(response, 200, { ...store.status(), ...(mode === "hosted" ? { hosted: true } : {}) });
    if (route === "/api/tree") return sendTree(request, response, store.current());
    const file = page.get(route);
    if (file) return send(response, 200, file.type, file.body);
    return send(response, 404, TEXT, "not found\n");
  }

  // WHY: an error that leaves an async handler ends the whole server, and a connection
  // that breaks in the middle of a push is such an error.
  return async function handle(request, response) {
    try {
      await answer(request, response);
    } catch (error) {
      if (error.code !== "ECONNRESET") log(`a request failed: ${error.name}`);
      if (response.headersSent) response.destroy();
      else send(response, 500, TEXT, "error\n");
    }
  };
}

function sendTree(request, response, current) {
  if (!current) return sendJson(response, 404, { error: "no snapshot yet" });
  const etag = `"${current.hash}"`;
  const known = String(request.headers["if-none-match"] ?? "").split(",").map((tag) => tag.trim().replace(/^W\//, ""));
  if (known.includes(etag)) {
    response.writeHead(304, { ...HEADERS, ETag: etag });
    return response.end();
  }
  return send(response, 200, JSON_TYPE, current.body, { ETag: etag });
}

// --- the two servers --------------------------------------------------------------------

// What this server runs from. A folder stands for the files in it.
const SOURCES = ["bin/flow.mjs", "lib/dashboard", "lib/state.mjs", "lib/records.mjs", "lib/tree.mjs", "dashboard"];

// One string that differs when a source file changed, appeared or went away.
function sourceTimes() {
  const time = (file) => `${file} ${fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? "missing"}`;
  return SOURCES.flatMap((name) => {
    const full = path.join(REPO, name);
    const isDir = fs.statSync(full, { throwIfNoEntry: false })?.isDirectory();
    return isDir ? fs.readdirSync(full).sort().map((entry) => time(path.join(full, entry))) : [time(full)];
  }).join("\n");
}

// address: undefined is every interface.
function listen(server, port, address) {
  return new Promise((resolve, reject) => {
    server.once("error", (error) => {
      const what = error.code === "EADDRINUSE" ? `port ${port} is already in use` : `port ${port} cannot be used (${error.code ?? error.message})`;
      reject(new FlowError(what, "pick another port, e.g. flow dashboard --port 4681"));
    });
    server.listen(port, address, resolve);
  });
}

function close(server) {
  server.close();
  server.closeAllConnections(); // a browser keeps its connection open; close() alone waits for it
}

function refuseVariables(problems) {
  if (!problems.length) return;
  fail(`the sign-in cannot start: ${problems.length === 1 ? "a variable is" : `${problems.length} variables are`} missing or malformed`, "set them as the README says (Dashboard)", {
    detail: problems.map((line) => `  ${line}`),
  });
}

const logLine = (line) => console.log(`flow dashboard: ${line}`);

// AUTH_MODE=google turns the sign-in on for a local server too. Another word is refused:
// a typing mistake must not leave the page open behind a tunnel.
function readAuthMode(env) {
  const mode = (env.AUTH_MODE ?? "").trim();
  if (mode === "" || mode === "off") return "off";
  if (mode === "google") return "google";
  fail("AUTH_MODE is neither google nor off", "AUTH_MODE=google turns the sign-in on; without the variable it is off");
}

// Resolves once the server listens, to { port, isWalled, stop }. onUpdate is called once
// when restartOnUpdate is set and a source file changed.
export async function startDashboard({ port = DEFAULT_PORT, restartOnUpdate = false, onUpdate = () => {}, build = runSnapshot, marker = changeMarker, env = process.env, fetch = globalThis.fetch, log = logLine } = {}) {
  const startedFrom = restartOnUpdate ? sourceTimes() : null;
  const isWalled = readAuthMode(env) === "google";
  const { problems, config } = isWalled ? readSignIn(env) : { problems: [], config: null };
  refuseVariables(problems);
  const settings = readPushSettings();

  const store = createStore();
  const wall = isWalled ? createSignIn({ config, loginPage: loadLogin(), fetch, log }) : null;
  const server = http.createServer(createHandler({ store, page: loadPage(), wall, hostName: config?.hostName ?? null, log }));
  // This machine only, also with a sign-in: a tunnel runs on this machine.
  await listen(server, port, "127.0.0.1");

  const tick = createLoop({ store, marker, build });
  const push = settings ? createPusher({ store, settings, fetch, log }) : async () => {};
  const beat = () => tick().then(push);
  const timer = setInterval(() => {
    if (restartOnUpdate && sourceTimes() !== startedFrom) {
      stop();
      onUpdate();
      return;
    }
    beat();
  }, TICK_MS);
  beat();

  function stop() {
    clearInterval(timer);
    close(server);
  }
  return { port: server.address().port, isWalled, stop };
}

// The hosted server: no state dir, no file written, the snapshot in memory only. It does
// not start without the sign-in and the push token. Resolves like startDashboard().
export async function startHosted({ port = DEFAULT_PORT, env = process.env, fetch = globalThis.fetch, log = logLine } = {}) {
  const { problems, config } = readSignIn(env);
  const mode = (env.AUTH_MODE ?? "").trim();
  refuseVariables([
    ...problems,
    ...variableProblems(env, { [TOKEN_VARIABLE]: tokenProblem }),
    ...(mode === "" || mode === "google" ? [] : ["AUTH_MODE is not google: a hosted dashboard always has the sign-in"]),
  ]);

  const store = createStore();
  const receive = createReceiver({ store, token: env[TOKEN_VARIABLE].trim() });
  const server = http.createServer(createHandler({ store, page: loadPage(), mode: "hosted", wall: createSignIn({ config, loginPage: loadLogin(), fetch, log }), receive, log }));
  await listen(server, port);
  return { port: server.address().port, isWalled: true, stop: () => close(server) };
}
