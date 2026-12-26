import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { createHandler, createLoop, createStore, loadPage, runSnapshot } from "../lib/dashboard/server.mjs";
import { request, startFlow, until } from "./dashboard-helpers.mjs";
import { ROOT, assertRefusal, setup } from "./helpers.mjs";

const SNAPSHOT = { format: 1, generatedAt: "2026-10-26T09:00:00Z", hash: "abc", tree: [] };

// A server on a free port with a store the test fills itself.
async function serve(t, options = {}) {
  const store = createStore();
  const server = http.createServer(createHandler({ store, page: loadPage(), ...options }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { store, port: server.address().port };
}

const statusOf = async (port) => JSON.parse((await request(port, "/api/status")).body);

// protects: AC4: each route answers with its type, and every answer (200, 304, 403, 404, 405) carries the security headers; the tree has its hash as ETag and gives 304 to a browser that has it; no snapshot is 404 and a null hash
// fails_when: a route, a type, a header or a status differs
// no_claim: that a browser obeys the policy (QA sees the page work under it)
test("the server answers its routes with their headers", async (t) => {
  const { store, port } = await serve(t);
  assert.deepEqual(await statusOf(port), { format: 1, hash: null, ageMs: null });
  assert.equal((await request(port, "/api/tree")).status, 404);

  store.put(SNAPSHOT);
  const { ageMs, ...status } = await statusOf(port);
  assert.deepEqual(status, { format: 1, hash: "abc" });
  assert.ok(ageMs >= 0 && ageMs < 60_000, String(ageMs));

  const types = {
    "/": /^text\/html/,
    "/?from=home": /^text\/html/,
    "/app.js": /^text\/javascript/,
    "/view.mjs": /^text\/javascript/,
    "/app.css": /^text\/css/,
    "/api/status": /^application\/json/,
    "/api/tree": /^application\/json/,
    "/healthz": /^text\/plain/,
  };
  const answers = [];
  for (const [route, type] of Object.entries(types)) {
    const answer = await request(port, route);
    assert.equal(answer.status, 200, route);
    assert.match(answer.headers["content-type"], type, route);
    answers.push(answer);
  }
  assert.equal(answers.at(-1).body, "ok");
  assert.equal(answers[2].body, fs.readFileSync(path.join(ROOT, "dashboard", "app.js"), "utf8"));

  const tree = await request(port, "/api/tree");
  assert.deepEqual(JSON.parse(tree.body), SNAPSHOT);
  assert.equal(tree.headers.etag, '"abc"');
  const same = await request(port, "/api/tree", { headers: { "If-None-Match": '"abc"' } });
  assert.deepEqual([same.status, same.body], [304, ""]);
  assert.equal((await request(port, "/api/tree", { headers: { "If-None-Match": '"old"' } })).status, 200);

  const refused = [
    [404, await request(port, "/nothing")],
    [405, await request(port, "/", { method: "POST" })],
    [405, await request(port, "/api/tree", { method: "DELETE" })],
    [403, await request(port, "/", { headers: { Host: `evil.example:${port}` } })],
  ];
  for (const [code, answer] of refused) assert.equal(answer.status, code);
  assert.equal(refused[1][1].headers.allow, "GET");
  for (const answer of [...answers, same, ...refused.map(([, answer]) => answer)]) {
    assert.equal(answer.headers["cache-control"], "no-store");
    assert.equal(answer.headers["x-content-type-options"], "nosniff");
    assert.equal(answer.headers["x-frame-options"], "DENY");
    assert.equal(answer.headers["referrer-policy"], "no-referrer");
    assert.equal(answer.headers["content-security-policy"], "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  }
});

// protects: AC4 and AC21's file-name half: only localhost, 127.0.0.1 and [::1] with the server's own port pass as Host; a name outside the page's files is 404, also when it leaves the folder or names a real file of the repo
// fails_when: another site's name, a missing or another port gets data, or a path reaches a file by its name on disk
// no_claim: —
test("a foreign Host is 403 and an unknown file name is 404", async (t) => {
  const { store, port } = await serve(t);
  store.put(SNAPSHOT);
  for (const host of [`localhost:${port}`, `LOCALHOST:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) {
    assert.equal((await request(port, "/api/tree", { headers: { Host: host } })).status, 200, host);
  }
  for (const host of ["localhost", `localhost:${port + 1}`, `evil.example:${port}`, `localhost.evil.example:${port}`, "evil.example"]) {
    const answer = await request(port, "/api/tree", { headers: { Host: host } });
    assert.equal(answer.status, 403, host);
    assert.doesNotMatch(answer.body, /tree/);
  }
  for (const route of ["/index.html", "/login.html", "/app.js/", "/../app.js", "/../package.json", "/%2e%2e/package.json", "/..%2fpackage.json", "//app.js", "/dashboard/app.js", "/lib/state.mjs", "/constructor", "/__proto__"]) {
    assert.equal((await request(port, route)).status, 404, route);
  }
});

// protects: createHandler() on its own: with mode "hosted" any Host is answered and the status says hosted; a wall stands before every route but /healthz, and what it answers is final
// fails_when: a route is served past the wall, or /healthz is not
// no_claim: the sign-in itself (dashboard-auth.test.mjs)
test("createHandler() has a hosted mode and a place for a sign-in", async (t) => {
  const seen = [];
  const wall = async (incoming, response, route) => {
    seen.push(route);
    if (incoming.headers.cookie === "in") return false;
    response.writeHead(401).end();
    return true;
  };
  const { port } = await serve(t, { mode: "hosted", wall });
  const headers = { Host: "dash.example" };
  assert.equal((await request(port, "/healthz", { headers })).status, 200);
  assert.deepEqual(seen, []);
  for (const route of ["/", "/app.js", "/api/status", "/api/tree", "/nothing"]) assert.equal((await request(port, route, { headers })).status, 401, route);
  const status = await request(port, "/api/status", { headers: { ...headers, Cookie: "in" } });
  assert.deepEqual(JSON.parse(status.body), { format: 1, hash: null, ageMs: null, hosted: true });
});

// A loop with a clock, marker and builder the test drives. finish/refuse end the running build.
function fakeLoop() {
  const world = { now: 0, marker: "m1", builds: 0 };
  const store = createStore({ now: () => world.now });
  let settle;
  const build = () => {
    world.builds += 1;
    return new Promise((resolve, reject) => (settle = { resolve, reject }));
  };
  const tick = createLoop({ store, marker: () => world.marker, build, now: () => world.now });
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  return {
    world,
    store,
    // Moves the clock and ticks; returns whether that started a build.
    async at(ms, marker = world.marker) {
      Object.assign(world, { now: ms, marker });
      const before = world.builds;
      tick();
      await turn();
      return world.builds > before;
    },
    async finish(hash = "h") {
      settle.resolve({ ...SNAPSHOT, hash });
      await turn();
    },
    async refuse(message) {
      settle.reject(new Error(message));
      await turn();
    },
  };
}

// protects: AC6: a build at start; none while the marker is the same, for 60 s after the last good build; one at the next tick after a change, also when the change came during a build; never two at once, however long one takes
// fails_when: the server builds on a timer although nothing changed, misses a change, or starts a second build beside a running one
// no_claim: the real 5 s timer (the --restart-on-update test waits for one tick)
test("a build starts after a change, else once a minute, and never twice at once", async () => {
  const loop = fakeLoop();
  assert.equal(await loop.at(0), true);
  assert.equal(await loop.at(5_000), false); // still building
  assert.equal(await loop.at(10_000, "m2"), false); // changed meanwhile
  await loop.finish();
  assert.equal(await loop.at(15_000), true); // that change is not lost
  await loop.finish();
  for (let ms = 20_000; ms < 75_000; ms += 5_000) assert.equal(await loop.at(ms), false, String(ms));
  assert.equal(await loop.at(75_000), true); // 60 s after the last good build
  assert.equal(await loop.at(500_000, "m3"), false);
  await loop.finish();
  assert.equal(loop.world.builds, 3);
});

// protects: AC6: with a marker that cannot be read, a build every 30 s; one as soon as it can be read again
// fails_when: a missing marker means building every tick, or never
// no_claim: —
test("a missing change marker counts as a change every 30 s", async () => {
  const loop = fakeLoop();
  assert.equal(await loop.at(0, null), true);
  await loop.finish();
  for (const ms of [5_000, 25_000]) assert.equal(await loop.at(ms), false, String(ms));
  assert.equal(await loop.at(30_000), true);
  await loop.finish();
  assert.equal(await loop.at(55_000), false);
  assert.equal(await loop.at(60_000), true);
  await loop.finish();
  assert.equal(await loop.at(65_000, "back"), true);
});

// protects: AC21: a POST that the browser marks as coming from another site is 403, on a route that exists and on one that does not; one from the page itself, or from a program that sends no such header, is judged by its route
// fails_when: another site's form or script can post here
// no_claim: a browser so old that it does not send Sec-Fetch-Site (the session cookie is SameSite=Lax, and the push needs its token)
test("a cross-site POST is 403", async (t) => {
  const taken = [];
  const { port } = await serve(t, { receive: async (incoming, response) => response.end(String(taken.push(incoming.url))) });
  const post = async (route, site) => (await request(port, route, { method: "POST", headers: site ? { "Sec-Fetch-Site": site } : {} })).status;
  for (const site of ["cross-site", "same-site", "made-up"]) for (const route of ["/api/push", "/", "/nothing"]) assert.equal(await post(route, site), 403, `${route} ${site}`);
  assert.deepEqual(taken, []);
  for (const site of ["same-origin", "none", null]) assert.equal(await post("/api/push", site), 200, String(site));
  assert.equal(await post("/", "same-origin"), 405);
});

// protects: an error inside a route is a 500 without details and one log line, and the server goes on
// fails_when: one broken request ends the server
// no_claim: —
test("an error in one request does not stop the server", async (t) => {
  const lines = [];
  const wall = async () => {
    throw new TypeError("with a detail");
  };
  const { port } = await serve(t, { wall, log: (line) => lines.push(line) });
  const answer = await request(port, "/");
  assert.deepEqual([answer.status, answer.body, lines], [500, "error\n", ["a request failed: TypeError"]]);
  assert.equal((await request(port, "/healthz")).status, 200);
});

// protects: AC5: a failed build keeps the last good snapshot and its age and puts the error into the status; the next good build clears it; a failing build is tried again once the last good one is 60 s old
// fails_when: a failure empties the page, renews the age, or its error stays for good
// no_claim: —
test("a failed build keeps the last snapshot and reports its error", async () => {
  const loop = fakeLoop();
  await loop.at(0);
  await loop.refuse("first error");
  assert.deepEqual(loop.store.status(), { format: 1, hash: null, ageMs: null, error: "first error" });
  assert.equal(await loop.at(5_000), true); // nothing to show yet: try again
  await loop.finish("good");
  assert.deepEqual(loop.store.status(), { format: 1, hash: "good", ageMs: 0 });

  assert.equal(await loop.at(10_000, "m2"), true);
  await loop.refuse("second error");
  assert.deepEqual(loop.store.status(), { format: 1, hash: "good", ageMs: 5_000, error: "second error" });
  assert.equal(JSON.parse(loop.store.current().body).hash, "good");
  assert.equal(await loop.at(15_000), false);
  assert.equal(await loop.at(65_000), true);
  await loop.finish("better");
  assert.deepEqual(loop.store.status(), { format: 1, hash: "better", ageMs: 0 });
});

// protects: runSnapshot() returns the command's snapshot; a failing command gives its first error line, another format or something that is no snapshot gives one line that says so
// fails_when: a snapshot of a newer flow is shown as if it were understood, or an error has several lines
// no_claim: the 60 s and 16 MiB limits (options of execFile, not run into here)
test("runSnapshot() builds through the command and refuses what it does not understand", async (t) => {
  const ctx = setup(t);
  await assert.rejects(runSnapshot({ env: ctx.env }), /^Error: flow dashboard: state dir .* is not set up$/);
  ctx.init();
  assert.deepEqual((await runSnapshot({ env: ctx.env })).tree, []);

  const fake = path.join(ctx.root, "fake-flow.mjs");
  const printing = (text) => fs.writeFileSync(fake, `console.log(${JSON.stringify(text)});`);
  printing(JSON.stringify({ ...SNAPSHOT, format: 2 }));
  await assert.rejects(runSnapshot({ flow: fake, env: ctx.env }), /^Error: the snapshot has format 2, this server reads 1: restart flow dashboard$/);
  printing("not json");
  await assert.rejects(runSnapshot({ flow: fake, env: ctx.env }), /^Error: the snapshot is not valid JSON$/);
  printing(JSON.stringify({ format: 1 }));
  await assert.rejects(runSnapshot({ flow: fake, env: ctx.env }), /^Error: the snapshot has no hash or no tree$/);
});

// protects: AC5 and AC7 on the real command: it serves the state dir's tree; with the state lock held by another process the status still answers within a second; SIGTERM ends it within a second with exit 0, although a build is waiting for the lock and a browser keeps a connection open
// fails_when: the server reads the state dir itself (every request would wait for the lock), or stopping waits for a child or a connection
// no_claim: that the waiting snapshot child ends at once (it ends when the lock is free, or after 45 s)
test("a held state lock freezes neither the answers nor the stop", async (t) => {
  const ctx = setup(t);
  ctx.init();
  ctx.seed({ "initiatives/I-1/initiative.json": { id: "I-1", name: "One" } });
  const lock = path.join(ctx.state, ".lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, command: "test", startedAt: new Date().toISOString() }));
  t.after(() => fs.rmSync(lock, { force: true }));
  const { child, port, exited } = await startFlow(t, ctx);
  await new Promise((resolve) => setTimeout(resolve, 1_000)); // the first build has reached the lock
  let from = Date.now();
  assert.deepEqual(await statusOf(port), { format: 1, hash: null, ageMs: null });
  assert.ok(Date.now() - from < 1_000, `answered after ${Date.now() - from} ms`);

  fs.rmSync(lock);
  await until("the first snapshot", async () => (await statusOf(port)).hash);
  assert.equal(JSON.parse((await request(port, "/api/tree")).body).tree[0].title, "One");

  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  await new Promise((resolve, reject) => http.get({ port, host: "127.0.0.1", path: "/healthz", agent }, (response) => response.resume().on("end", resolve)).on("error", reject));
  from = Date.now();
  child.kill("SIGTERM");
  const result = await exited;
  assert.ok(result.at - from < 1_000, `stopped after ${result.at - from} ms`);
  assert.deepEqual([result.code, result.signal, result.stderr], [0, null, ""]);
});

// protects: AC7: SIGINT ends the server with exit 0 while its snapshot child still waits for the lock; a taken port is a two-line refusal that names the port and another way, and so is a --port that is no port or a stray word
// fails_when: Ctrl-C is ignored as in the other flow commands, or a taken port is a stack trace
// no_claim: Ctrl-C in a real terminal (it also reaches the child, which ignores it and ends by itself)
test("SIGINT stops the server, and a port it cannot use is refused", async (t) => {
  const ctx = setup(t);
  ctx.init();
  const lock = path.join(ctx.state, ".lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, command: "test", startedAt: new Date().toISOString() }));
  t.after(() => fs.rmSync(lock, { force: true }));
  const { child, port, exited } = await startFlow(t, ctx);

  assertRefusal(ctx.run(["dashboard", "--port", String(port)]), { first: new RegExp(`^flow dashboard: port ${port} is already in use$`), fix: /--port \d+/ });
  for (const bad of ["99999", "abc", "-1", "1e3", ""]) assertRefusal(ctx.run(["dashboard", `--port=${bad}`]), { first: /^flow dashboard: --port ".*" is not a port number$/ });
  assertRefusal(ctx.run(["dashboard", "start"]), { first: /^flow dashboard: unexpected argument "start"$/ });

  const from = Date.now();
  child.kill("SIGINT");
  const result = await exited;
  assert.equal(result.code, 0);
  assert.ok(Date.now() - from < 1_000, `stopped after ${Date.now() - from} ms`);
});

// protects: AC7: with --restart-on-update the server exits 0 at the first tick after one of its source files changed, and says why
// fails_when: it goes on serving old code after a pull, or exits with an error
// no_claim: that launchd starts it again (KeepAlive in the LaunchAgent, a later change); that without the option it keeps running
test("--restart-on-update exits 0 after a source file's time changes", async (t) => {
  const ctx = setup(t);
  ctx.init();
  // A copy of the program, so that no file of this repo is touched.
  const copy = path.join(ctx.root, "copy");
  for (const name of ["bin", "lib", "dashboard", "package.json"]) fs.cpSync(path.join(ROOT, name), path.join(copy, name), { recursive: true });
  const { child, exited } = await startFlow(t, ctx, ["--restart-on-update"], { flow: path.join(copy, "bin", "flow.mjs") });
  assert.equal(child.exitCode, null);
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(copy, "dashboard", "view.mjs"), later, later);
  const result = await exited;
  assert.deepEqual([result.code, result.signal, result.stderr], [0, null, ""]);
  assert.match(result.stdout, /its files changed/);
});
