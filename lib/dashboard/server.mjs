// flow dashboard: a small HTTP server for the page in dashboard/ and the snapshot it
// shows. Read only: no route changes a session or the state dir.
// The parts, each usable on its own by the tests and by the hosted mode to come:
//   createStore    the last good snapshot, in memory
//   createLoop     when to build a new snapshot
//   runSnapshot    builds one, in a child process
//   createHandler  the routes
//   startDashboard the local server: all of them together

import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FlowError } from "../fail.mjs";
import { changeMarker } from "../state.mjs";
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

const HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
const TEXT = "text/plain; charset=utf-8";
const JSON_TYPE = "application/json; charset=utf-8";

const PAGE_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/view.mjs": ["view.mjs", "text/javascript; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
};

// Read once at start and served by exact name, so no request can name another file.
export function loadPage(dir = path.join(REPO, "dashboard")) {
  return new Map(Object.entries(PAGE_FILES).map(([route, [name, type]]) => [route, { type, body: fs.readFileSync(path.join(dir, name)) }]));
}

function send(response, status, type, body, extra = {}) {
  response.writeHead(status, { ...HEADERS, "Content-Type": type, ...extra });
  response.end(body);
}

// A page on another site can point its own name at 127.0.0.1 and read the answers as if
// they were its own. Its requests still carry that name in Host.
function isLocalHost(host, port) {
  return ["localhost", "127.0.0.1", "[::1]"].some((name) => String(host).toLowerCase() === `${name}:${port}`);
}

// mode "local": answers only requests addressed to this machine. mode "hosted": any Host,
// and the status says so, which lets the page name what it waits for.
// wall: the place for a sign-in. An async (request, response, route) that returns true
// when it has answered the request itself; everything but /healthz is behind it.
export function createHandler({ store, page, mode = "local", wall = null }) {
  return async function handle(request, response) {
    if (mode === "local" && !isLocalHost(request.headers.host, request.socket.localPort)) return send(response, 403, TEXT, "forbidden\n");
    if (request.method !== "GET") return send(response, 405, TEXT, "method not allowed\n", { Allow: "GET" });
    // The raw path, never a parsed URL: parsing would turn /../app.js into /app.js.
    const route = request.url.split("?", 1)[0];
    if (route === "/healthz") return send(response, 200, TEXT, "ok");
    if (wall && (await wall(request, response, route))) return;

    if (route === "/api/status") {
      const status = { ...store.status(), ...(mode === "hosted" ? { hosted: true } : {}) };
      return send(response, 200, JSON_TYPE, JSON.stringify(status));
    }
    if (route === "/api/tree") return sendTree(request, response, store.current());
    const file = page.get(route);
    if (file) return send(response, 200, file.type, file.body);
    return send(response, 404, TEXT, "not found\n");
  };
}

function sendTree(request, response, current) {
  if (!current) return send(response, 404, JSON_TYPE, JSON.stringify({ error: "no snapshot yet" }));
  const etag = `"${current.hash}"`;
  const known = String(request.headers["if-none-match"] ?? "").split(",").map((tag) => tag.trim().replace(/^W\//, ""));
  if (known.includes(etag)) {
    response.writeHead(304, { ...HEADERS, ETag: etag });
    return response.end();
  }
  return send(response, 200, JSON_TYPE, current.body, { ETag: etag });
}

// --- the local server -------------------------------------------------------------------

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

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", (error) => {
      const what = error.code === "EADDRINUSE" ? `port ${port} is already in use` : `port ${port} cannot be used (${error.code ?? error.message})`;
      reject(new FlowError(what, "pick another port, e.g. flow dashboard --port 4681"));
    });
    // This machine only. Never another address: nothing here asks who is calling.
    server.listen(port, "127.0.0.1", resolve);
  });
}

// Resolves once the server listens, to { port, stop }. onUpdate is called once when
// restartOnUpdate is set and a source file changed.
export async function startDashboard({ port = DEFAULT_PORT, restartOnUpdate = false, onUpdate = () => {}, build = runSnapshot, marker = changeMarker } = {}) {
  const startedFrom = restartOnUpdate ? sourceTimes() : null;
  const store = createStore();
  const server = http.createServer(createHandler({ store, page: loadPage() }));
  await listen(server, port);

  const tick = createLoop({ store, marker, build });
  const timer = setInterval(() => {
    if (restartOnUpdate && sourceTimes() !== startedFrom) {
      stop();
      onUpdate();
      return;
    }
    tick();
  }, TICK_MS);
  tick();

  function stop() {
    clearInterval(timer);
    server.close();
    server.closeAllConnections(); // a browser keeps its connection open; close() alone waits for it
  }
  return { port: server.address().port, stop };
}
