// The way of a snapshot from the Mac to a hosted server: the route that takes it, the
// Mac's side, the settings file and push-config. Every token here is made up.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { sign } from "../lib/dashboard/auth.mjs";
import { createPusher, createReceiver, readPushSettings, settingsFile, writePushConfig } from "../lib/dashboard/push.mjs";
import { createHandler, createStore, loadPage } from "../lib/dashboard/server.mjs";
import { HOSTED_ENV, assertNoSecret, request, startFlow, until } from "./dashboard-helpers.mjs";
import { assertRefusal, setup } from "./helpers.mjs";

const TOKEN = HOSTED_ENV.FLOW_DASHBOARD_PUSH_TOKEN;
const [A, B] = ["a".repeat(64), "b".repeat(64)];
const STEP = { kind: "step", id: "APP-1/build", title: "Build", status: "Done", children: [] };
const ISSUE = { kind: "issue", id: "APP-1", title: "An issue", status: "Done", children: [STEP] };
const snapshot = (hash, tree = [ISSUE]) => ({ format: 1, generatedAt: "2026-10-26T09:00:00Z", hash, tree });
const heartbeat = (hash) => ({ format: 1, generatedAt: "2026-10-26T09:00:00Z", hash });

// A host's push route with a clock of the test's own and without the wall. port: 0 is a free one.
async function host(t, { now = () => 0, port = 0 } = {}) {
  const store = createStore({ now });
  const receive = createReceiver({ store, token: TOKEN, now });
  const server = http.createServer(createHandler({ store, page: loadPage(), mode: "hosted", receive }));
  await new Promise((resolve) => server.listen(port, "localhost", resolve));
  const stop = () => {
    server.close();
    server.closeAllConnections();
  };
  t.after(stop);
  const { address, port: actual } = server.address();
  const push = (body, headers = {}) =>
    new Promise((resolve, reject) => {
      const outgoing = http.request({ host: address, port: actual, path: "/api/push", method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, ...headers }, agent: false }, async (response) => {
        let text = "";
        for await (const chunk of response) text += chunk;
        resolve({ status: response.statusCode, body: JSON.parse(text) });
      });
      outgoing.on("error", reject);
      outgoing.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  return { store, port: actual, address, push, stop };
}

// protects: AC13: a pushed snapshot is what the host shows; a heartbeat for its hash renews the age and nothing else; one for an unknown hash is answered with what the host holds and changes nothing; the next snapshot replaces the last
// fails_when: a heartbeat makes old data look fresh, or the sender is not told that the host lacks its tree
// no_claim: that the hash fits the tree: the sender has the token
test("a push replaces the snapshot, a heartbeat only renews its age", async (t) => {
  const clock = { now: 0 };
  const { store, push } = await host(t, { now: () => clock.now });
  assert.deepEqual(await push(heartbeat(A)), { status: 200, body: { ok: true, have: null } });
  assert.deepEqual(store.status(), { format: 1, hash: null, ageMs: null });

  assert.deepEqual(await push({ ...snapshot(A), more: "not kept" }), { status: 200, body: { ok: true, have: A } });
  assert.deepEqual(JSON.parse(store.current().body), snapshot(A));
  clock.now = 30_000;
  assert.equal(store.status().ageMs, 30_000);
  assert.deepEqual(await push(heartbeat(A)), { status: 200, body: { ok: true, have: A } });
  assert.equal(store.status().ageMs, 0);

  clock.now = 60_000;
  assert.deepEqual(await push(heartbeat(B)), { status: 200, body: { ok: true, have: A } });
  assert.deepEqual(store.status(), { format: 1, hash: A, ageMs: 30_000 });
  assert.deepEqual(await push(snapshot(B, [])), { status: 200, body: { ok: true, have: B } });
  assert.deepEqual(store.status(), { format: 1, hash: B, ageMs: 0 });
});

// protects: AC13: a wrong or missing token is 401 and the eleventh in a minute 429, for that address and that minute only, while the right token still passes; another format is 409 with the one the host reads; a body over 8 MiB is 413; anything that is not a snapshot is 400. None of them changes what the host holds
// fails_when: a stranger's data is shown, a stranger can shut the Mac out, or the page gets a tree it cannot draw
// no_claim: that a stranger cannot make up an address
test("a push that is not right is refused and changes nothing", async (t) => {
  const clock = { now: 0 };
  const { store, push } = await host(t, { now: () => clock.now });
  await push(snapshot(A));
  const wrong = ["Bearer made-up", `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}x`, TOKEN, `Basic ${TOKEN}`, ""];
  for (let count = 0; count < 10; count++) assert.deepEqual(await push(snapshot(B), { Authorization: wrong[count % wrong.length] }), { status: 401, body: { error: "wrong token" } });
  assert.equal((await push(snapshot(B), { Authorization: "" })).status, 429);
  assert.equal((await push(snapshot(B), { Authorization: "", "X-Forwarded-For": "192.0.2.1" })).status, 401);
  assert.equal((await push(heartbeat(A))).status, 200);
  clock.now = 60_000;
  assert.equal((await push(snapshot(B), { Authorization: "" })).status, 401);

  assert.deepEqual(await push({ ...snapshot(B), format: 2 }), { status: 409, body: { error: "another format", format: 1 } });
  assert.equal((await push(JSON.stringify(snapshot(B)) + " ".repeat(8 * 1024 * 1024))).status, 413);
  const step = (change) => snapshot(B, [{ ...ISSUE, children: [{ ...STEP, ...change }] }]);
  const deep = [0, 1, 2, 3].reduce((children) => [{ ...ISSUE, children }], [STEP]);
  const shapes = ["", "not json", "null", '"text"', heartbeat("abc"), heartbeat([A]), heartbeat(`${A}\n`), { format: 1, hash: B, tree: [] }, snapshot(B, null), snapshot(B, {}), step({ status: "Broken" }), step({ kind: "other" }), step({ title: 5 }), step({ children: undefined }), step({ children: [STEP, null] }), snapshot(B, deep)];
  for (const shape of shapes) assert.equal((await push(shape)).status, 400, JSON.stringify(shape));
  assert.equal(store.current().hash, A);
});

// protects: a push that breaks off in the middle leaves the host running, with what it held and without a log line
// fails_when: a Mac that loses its network in the middle of a push ends the server
// no_claim: —
test("a push that breaks off does not stop the host", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { store, port, push, address } = await host(t);
  await push(snapshot(A));
  await new Promise((resolve) => {
    const outgoing = http.request({ host: address, port, path: "/api/push", method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Length": 1000 }, agent: false });
    outgoing.on("error", () => {});
    outgoing.on("close", resolve);
    outgoing.write("{", () => setTimeout(() => outgoing.destroy(), 50)); // the host is reading by then
  });
  assert.deepEqual(await push(heartbeat(A)), { status: 200, body: { ok: true, have: A } });
  assert.equal(store.current().hash, A);
  assert.equal(log.mock.callCount(), 0);
});

// protects: AC14: against a real host: the first push sends the tree, the next only the hash, not before 30 s; a new tree goes out at once; after the host restarted, the next heartbeat brings the tree again without another wait; never two requests at once
// fails_when: the tree is sent every 30 s, or a restarted host waits for a change on the Mac
// no_claim: the real 5 s timer that calls push()
test("the Mac sends the tree when the host lacks it, else its hash", async (t) => {
  const clock = { now: 0 };
  const now = () => clock.now;
  const first = await host(t, { now });
  const lines = [];
  const bodies = [];
  let running = 0;
  const counting = async (url, options) => {
    bodies.push(JSON.parse(options.body));
    assert.equal(++running, 1, "two requests at once");
    try {
      return await fetch(url, options);
    } finally {
      running -= 1;
    }
  };
  const store = createStore({ now });
  const push = createPusher({ store, settings: { pushUrl: `http://localhost:${first.port}/api/push`, pushToken: TOKEN }, fetch: counting, now, log: (line) => lines.push(line) });
  // What went out at this moment: "tree" or "hash" per request.
  const sent = async (ms) => {
    clock.now = ms;
    bodies.length = 0;
    await Promise.all([push(), push()]);
    return bodies.map((body) => (body.tree ? "tree" : "hash"));
  };

  assert.deepEqual(await sent(0), []); // nothing built yet
  store.put(snapshot(A));
  assert.deepEqual(await sent(0), ["tree"]);
  assert.deepEqual(JSON.parse(first.store.current().body), snapshot(A));
  assert.deepEqual(await sent(5_000), []);
  assert.deepEqual(await sent(25_000), []);
  assert.deepEqual(await sent(30_000), ["hash"]);
  assert.equal(first.store.status().ageMs, 0);
  store.put(snapshot(B));
  assert.deepEqual(await sent(35_000), ["tree"]);
  assert.equal(first.store.current().hash, B);

  first.stop();
  const second = await host(t, { now, port: first.port });
  assert.deepEqual(await sent(65_000), ["hash", "tree"]);
  assert.equal(second.store.current().hash, B);
  assert.deepEqual(await sent(95_000), ["hash"]);
  assert.deepEqual(lines, ["push: ok"]);
});

// protects: AC14: a push that fails never throws, is not repeated before the next one is due, and is logged only when the outcome changes, with a reason and without the token; a failing build sends no heartbeat. The request carries the token, follows no redirect and has a time limit
// fails_when: a host that is down fills the log or stops the server, or old data looks fresh on the host
// no_claim: that the limit is 10 s (AbortSignal is trusted)
test("a failed push is logged once and tried again when due", async () => {
  const clock = { now: 0 };
  const now = () => clock.now;
  const answer = (status, body) => async () => new Response(JSON.stringify(body), { status });
  const world = { calls: [], fetch: null };
  const lines = [];
  const store = createStore({ now });
  const push = createPusher({
    store,
    settings: { pushUrl: "https://dash.example/api/push", pushToken: TOKEN },
    fetch: (url, options) => (world.calls.push({ url, options }), world.fetch()),
    now,
    log: (line) => lines.push(line),
  });
  store.put(snapshot(A));
  const down = async () => {
    throw Object.assign(new TypeError(`Bearer ${TOKEN}`), { cause: { code: "ECONNREFUSED" } });
  };
  const steps = [
    [down, "push: failed, ECONNREFUSED"],
    [down, null],
    [async () => { throw new DOMException("late", "TimeoutError"); }, "push: failed, no answer in time"],
    [answer(401, { error: "wrong token" }), "push: failed, the host does not know this token (FLOW_DASHBOARD_PUSH_TOKEN there)"],
    [answer(409, { format: 2 }), "push: failed, the host reads format 2 and this flow sends 1: update the older one"],
    [answer(502, null), "push: failed, the host answered 502"],
    [async () => new Response("<html>"), "push: failed, the host answered 200"],
    [answer(200, { ok: true, have: A }), "push: ok"],
    [answer(200, { ok: true, have: A }), null],
  ];
  for (const [index, [reply, line]] of steps.entries()) {
    clock.now = index * 30_000;
    lines.length = 0;
    world.fetch = reply;
    await push();
    clock.now += 5_000;
    await push();
    assert.equal(world.calls.length, index + 1);
    assert.deepEqual(lines, line ? [line] : []);
    assertNoSecret(lines.join("\n"));
  }
  // Every push until the first good answer had the tree, the last one only the hash.
  assert.deepEqual(world.calls.map(({ options }) => "tree" in JSON.parse(options.body)), steps.map((step, index) => index < steps.length - 1));
  const { url, options } = world.calls[0];
  assert.deepEqual([url, options.method, options.redirect, options.headers.Authorization], ["https://dash.example/api/push", "POST", "manual", `Bearer ${TOKEN}`]);
  assert.ok(options.signal instanceof AbortSignal);

  store.fail("flow dashboard: broken");
  clock.now += 300_000;
  await push();
  assert.equal(world.calls.length, steps.length);
});

// protects: a host that redirects the push gets it once and the address it names gets nothing, so the token stays where it was meant to go; the log line says that the host redirects, and not where to
// fails_when: the token travels on to another address, or the operator reads only "TypeError"
// no_claim: —
test("a redirected push is not followed and is named in the log", async (t) => {
  const seen = [];
  const host = http.createServer((request, response) => {
    seen.push(request.url);
    request.resume();
    response.writeHead(Number(request.url.slice(1, 4)) || 200, { Location: "/made-up-other-address" });
    response.end();
  });
  await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve));
  t.after(() => (host.close(), host.closeAllConnections()));
  for (const status of [301, 302, 303, 307, 308]) {
    const lines = [];
    const store = createStore();
    store.put(snapshot(A));
    // The real fetch: what it does with a redirect is the point.
    await createPusher({ store, settings: { pushUrl: `http://localhost:${host.address().port}/${status}`, pushToken: TOKEN }, log: (line) => lines.push(line) })();
    assert.deepEqual(lines, [`push: failed, the host redirects to another address (${status})`]);
  }
  assert.deepEqual(seen, ["/301", "/302", "/303", "/307", "/308"]);
});

// protects: AC14: the settings file is read only when its owner alone can open it and the address is https (http for localhost); each refusal has two lines, says how to fix it and prints no token; without the file the server starts and nothing is pushed
// fails_when: a token lies open to other users or travels unencrypted
// no_claim: that a mode of 600 keeps out an administrator
test("a settings file others can read, or an http address, is refused", async (t) => {
  const ctx = setup(t);
  ctx.init();
  const file = path.join(ctx.root, "dashboard.json");
  assert.equal(readPushSettings(file), null);
  const write = (value, mode = 0o600) => {
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
    fs.chmodSync(file, mode);
  };
  const good = { pushUrl: "https://dash.example/api/push", pushToken: TOKEN };
  write(good);
  assert.deepEqual(readPushSettings(file), good);
  write({ ...good, pushUrl: "http://localhost:4682/api/push" });
  assert.equal(readPushSettings(file).pushUrl, "http://localhost:4682/api/push");

  const refused = (value, mode, first, fix) => {
    write(value, mode);
    assert.throws(() => readPushSettings(file), (error) => first.test(error.what) && fix.test(error.fix) && !`${error.what}${error.fix}`.includes(TOKEN));
  };
  for (const mode of [0o644, 0o640, 0o604]) refused(good, mode, /holds a secret and other users can open it$/, /^chmod 600 \//);
  for (const pushUrl of ["http://dash.example/api/push", "http://localhost.example/api/push", "ftp://dash.example/", "dash.example", "https://a:b@dash.example/", undefined]) refused({ ...good, pushUrl }, 0o600, /^pushUrl in .* is not an https address$/, /https/);
  refused({ ...good, pushToken: "short" }, 0o600, /^pushToken in .* is not 32 or more/, /push-config/);
  for (const text of [`{"pushToken": "${TOKEN}"`, "", "null", '"text"']) refused(text, 0o600, /is not a JSON object$/, /push-config/);

  write(good, 0o644); // and the command refuses to start
  const result = ctx.run(["dashboard", "--port", "0"]);
  assertRefusal(result, { first: /^flow dashboard: .*dashboard\.json holds a secret and other users can open it$/, fix: /chmod 600/ });
  assertNoSecret(result.stderr);
});

// protects: the settings file lies next to the state dir, FLOW_DASHBOARD_CONFIG names another; a server on a scratch state dir does not read the one in the home folder, neither under node --test nor as a person runs it; under node --test without FLOW_STATE the path is refused
// fails_when: a trial server replaces the tree on the real host, or a test can reach the real settings
// no_claim: —
test("the settings file follows the state dir and is never the home folder's", async (t) => {
  const ctx = setup(t);
  ctx.init();
  const home = path.join(ctx.root, "home");
  const inHome = path.join(home, ".product-dev-flow", "dashboard.json");
  fs.mkdirSync(path.dirname(inHome), { recursive: true });
  fs.writeFileSync(inHome, "read by mistake", { mode: 0o644 }); // whoever reads it refuses to start

  const saved = { HOME: process.env.HOME, FLOW_STATE: process.env.FLOW_STATE, FLOW_DASHBOARD_CONFIG: process.env.FLOW_DASHBOARD_CONFIG };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.HOME = home;
  delete process.env.FLOW_DASHBOARD_CONFIG;
  process.env.FLOW_STATE = ctx.state;
  assert.equal(settingsFile(), path.join(ctx.root, "dashboard.json"));
  assert.equal(readPushSettings(), null);
  process.env.FLOW_DASHBOARD_CONFIG = path.join(ctx.root, "other.json");
  assert.equal(settingsFile(), path.join(ctx.root, "other.json"));
  delete process.env.FLOW_DASHBOARD_CONFIG;
  delete process.env.FLOW_STATE;
  assert.throws(() => settingsFile(), { what: "running under node --test without FLOW_STATE" });

  const env = { HOME: home, NODE_TEST_CONTEXT: "" };
  await startFlow(t, ctx, [], { env }); // starts: it did not read the file in the home folder
  // The same file does stop a server whose state dir is the home folder's.
  const real = ctx.run(["dashboard", "--port", "0"], { ...env, FLOW_STATE: "" });
  assertRefusal(real, { first: /home\/\.product-dev-flow\/dashboard\.json holds a secret and other users can open it$/ });
});

// protects: AC15: push-config writes the file with mode 600 and a new random token, whatever the umask, prints the token once with the name of its variable, and what it wrote is accepted by the server; it never writes over a file; an address that is no hosted dashboard's is refused
// fails_when: a second run replaces a token the host still has, or others can read the file
// no_claim: the terminal check of the command in a real terminal (reported live)
test("writePushConfig() writes a private file once and prints the token once", (t) => {
  const ctx = setup(t);
  const file = path.join(ctx.root, "new-dir", "dashboard.json");
  const umask = process.umask(0);
  t.after(() => process.umask(umask));
  const text = writePushConfig("https://dash.example", { isTerminal: true, file }).join("\n");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const settings = readPushSettings(file);
  assert.equal(settings.pushUrl, "https://dash.example/api/push");
  assert.equal(text.split(settings.pushToken).length, 2);
  assert.ok(text.includes(`FLOW_DASHBOARD_PUSH_TOKEN=${settings.pushToken}\n`));

  assert.throws(() => writePushConfig("https://other.example", { isTerminal: true, file }), { what: `${file} already exists` });
  assert.deepEqual(readPushSettings(file), settings);
  const other = path.join(ctx.root, "other.json");
  for (const address of ["http://dash.example", "dash.example", "https://dash.example/login", "https://dash.example/?a=1"]) assert.throws(() => writePushConfig(address, { isTerminal: true, file: other }), /is not the address of a hosted dashboard$/, address);
  assert.equal(fs.existsSync(other), false);
  writePushConfig("http://localhost:4682/", { isTerminal: true, file: other });
  assert.notEqual(readPushSettings(other).pushToken, settings.pushToken);
});

// protects: AC15: without a terminal the command refuses with exit 1 and writes nothing, so a session cannot put the token into its transcript; a missing or second address and a foreign option are refused
// fails_when: flow dashboard push-config works from a session or through a pipe
// no_claim: a session that sets up a terminal on purpose
test("push-config runs only in a terminal", (t) => {
  const ctx = setup(t);
  const file = path.join(ctx.root, "dashboard.json");
  const result = ctx.run(["dashboard", "push-config", "https://dash.example"]);
  assertRefusal(result, { first: /^flow dashboard: push-config prints a secret, so it only runs in a terminal$/ });
  assert.equal(result.stdout, "");
  assertRefusal(ctx.run(["dashboard", "push-config"]), { first: /^flow dashboard: push-config has no address$/ });
  assertRefusal(ctx.run(["dashboard", "push-config", "https://a.example", "b"]), { first: /unexpected argument "b"$/ });
  assertRefusal(ctx.run(["dashboard", "push-config", "https://a.example", "--port", "1"]), { first: /--port is not an option of flow dashboard push-config$/ });
  assert.equal(fs.existsSync(file), false);
});

// protects: AC12 to AC14 and AC17 on the real commands: a hosted server without a state dir says Waiting for the Mac's status until a local one pushes, then shows its tree to a signed-in browser; neither output, no file of the state dir and no new commit holds a token, a secret or an address; both stop with exit 0
// fails_when: the two commands do not find each other, or one of them prints a secret
// no_claim: a real host, HTTPS and Google (the owner's live check)
test("a local server pushes its tree to a hosted one", async (t) => {
  const ctx = setup(t);
  const away = { FLOW_STATE: path.join(ctx.root, "no-state-dir"), PORT: "0", ...HOSTED_ENV };
  const hosted = await startFlow(t, ctx, ["--hosted"], { env: away });
  const Cookie = `flow_session=${sign("session", "ada@example.com", Date.now(), HOSTED_ENV.AUTH_SESSION_SECRET)}`;
  const seen = async (route) => JSON.parse((await request(hosted.port, route, { headers: { Cookie } })).body);
  assert.deepEqual(await seen("/api/status"), { format: 1, hash: null, ageMs: null, hosted: true });

  ctx.init();
  ctx.seed({ "initiatives/I-1/initiative.json": { id: "I-1", name: "One" } });
  const commits = ctx.commits().length;
  fs.writeFileSync(path.join(ctx.root, "dashboard.json"), JSON.stringify({ pushUrl: `http://localhost:${hosted.port}/api/push`, pushToken: TOKEN }), { mode: 0o600 });
  const local = await startFlow(t, ctx);
  await until("the pushed tree", async () => (await seen("/api/status")).hash);
  assert.equal((await seen("/api/tree")).tree[0].title, "One");
  await until("the push in the log", () => local.out.stdout.includes("push: ok"));

  for (const { child, exited } of [local, hosted]) {
    child.kill("SIGTERM");
    const { code, stdout, stderr } = await exited;
    assert.deepEqual([code, stderr], [0, ""]);
    assertNoSecret(stdout);
  }
  assert.equal(fs.existsSync(away.FLOW_STATE), false);
  assert.equal(ctx.commits().length, commits);
  assert.equal(ctx.untracked(), "");
});
