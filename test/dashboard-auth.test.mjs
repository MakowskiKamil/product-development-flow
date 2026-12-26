// The sign-in: its variables, its cookies, the round trip to Google with a fake fetch,
// and the wall in front of a hosted and of a local server. Nothing here reaches Google.

import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FlowError, formatError } from "../lib/fail.mjs";
import { readSession, readSignIn, sign, verify } from "../lib/dashboard/auth.mjs";
import { startDashboard, startHosted } from "../lib/dashboard/server.mjs";
import { HOSTED_ENV, assertNoSecret, request } from "./dashboard-helpers.mjs";
import { assertRefusal, setup } from "./helpers.mjs";

// The servers here run in this process: no push settings, never the real file.
process.env.FLOW_DASHBOARD_CONFIG = path.join(os.tmpdir(), "flow-test-no-such-dir", "dashboard.json");

const SECRET = HOSTED_ENV.AUTH_SESSION_SECRET;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const HASH = "a".repeat(64);
const SNAPSHOT = { format: 1, generatedAt: "2026-10-26T09:00:00Z", hash: HASH, tree: [] };

const json = (status, value) => new Response(JSON.stringify(value), { status });

// Google as two answers; a test replaces the one it is about.
function fakeGoogle({ token = () => json(200, { access_token: "made-up-access-token" }), person = () => json(200, { email: "Ada@example.com", email_verified: true }) } = {}) {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, options });
    return url === "https://oauth2.googleapis.com/token" ? token() : person();
  };
  return { fetch, calls };
}

// A running server and its log. how: "hosted", or "local" with AUTH_MODE=google.
async function start(t, { how = "hosted", env = {}, google = fakeGoogle() } = {}) {
  const lines = [];
  const options = { port: 0, fetch: google.fetch, log: (line) => lines.push(line) };
  const server =
    how === "hosted"
      ? await startHosted({ ...options, env: { ...HOSTED_ENV, ...env } })
      : await startDashboard({ ...options, env: { ...HOSTED_ENV, AUTH_MODE: "google", ...env }, build: async () => SNAPSHOT, marker: () => "same" });
  t.after(server.stop);
  return { port: server.port, lines };
}

const sessionOf = (email, ageMs = 0, secret = SECRET) => `flow_session=${sign("session", email, Date.now() - ageMs, secret)}`;
const cookiesOf = (answer) => Object.fromEntries((answer.headers["set-cookie"] ?? []).map((line) => [line.split("=", 1)[0], line]));
const pairOf = (line) => line.split(";", 1)[0];
const get = (port, route, cookie, headers = {}) => request(port, route, { headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) } });

// Presses "Sign in with Google" and comes back with a code, as a browser would.
async function signIn(port, { state = null, query = "code=made-up-code", cookie = undefined } = {}) {
  const away = await get(port, "/auth/google");
  const given = new URL(away.headers.location).searchParams.get("state");
  return get(port, `/auth/google/callback?${query}&state=${state ?? given}`, cookie === undefined ? pairOf(cookiesOf(away).flow_oauth_state) : cookie);
}

// protects: AC10: a hosted server does not start without its six variables: the command refuses with exit 1, names every one, and starts nothing
// fails_when: a host with a forgotten variable serves the page, or the operator learns of one variable at a time
// no_claim: that Google accepts the values
test("--hosted refuses to start without its variables and names them all", (t) => {
  const ctx = setup(t); // no flow init: a host has no state dir
  const none = ctx.run(["dashboard", "--hosted", "--port", "0"], Object.fromEntries(Object.keys(HOSTED_ENV).map((name) => [name, ""])));
  assertRefusal(none, { first: /^flow dashboard: the sign-in cannot start: 6 variables are missing or malformed$/, fix: /README/ });
  assert.deepEqual(none.stderr.trim().split("\n").slice(1, -1), Object.keys(HOSTED_ENV).map((name) => `  ${name} is not set`));
  assert.equal(none.stdout, "");
  assertRefusal(ctx.run(["dashboard", "--hosted"], { ...HOSTED_ENV, PORT: "http" }), { first: /^flow dashboard: PORT "http" is not a port number$/ });
  assertRefusal(ctx.run(["dashboard", "plist", "--hosted"], HOSTED_ENV), { first: /--hosted is not an option of flow dashboard plist/ });
  assertRefusal(ctx.run(["dashboard", "--hosted", "--restart-on-update"], HOSTED_ENV), { first: /--restart-on-update is not an option of flow dashboard --hosted$/ });
});

// protects: AC10: every malformed variable is named and its value is not printed; the sign-in of a hosted server cannot be switched off; a local server with AUTH_MODE=google has the same refusals, and one with a mistyped AUTH_MODE does not start open
// fails_when: a wrong value is accepted, or shows up in a host's log
// no_claim: —
test("malformed variables are named and never printed", async () => {
  const refusal = async (startIt, env) => {
    try {
      (await startIt({ port: 0, env, log: () => {} })).stop();
    } catch (error) {
      assert.ok(error instanceof FlowError, error.stack);
      return formatError("flow dashboard", error);
    }
    throw new Error(`started with ${JSON.stringify(env)}`);
  };
  const wrong = {
    GOOGLE_CLIENT_ID: ["made up"],
    GOOGLE_CLIENT_SECRET: ["made\nup"],
    AUTH_REDIRECT_URI: ["http://made-up.example/auth/google/callback", "https://made-up.example/callback", "https://made-up.example/auth/google/callback?x=1", "https://made:up@made-up.example/auth/google/callback", "made-up"],
    AUTH_ALLOWED_EMAILS: [",", "ada@example.com, made-up", "made up@example.com"],
    AUTH_SESSION_SECRET: ["made-up-and-31-bytes-long-xxxxx"],
    FLOW_DASHBOARD_PUSH_TOKEN: ["made-up-and-31-bytes-long-xxxxx", "made-up long enough but with spaces in it"],
    AUTH_SESSION_NOT_BEFORE: ["made-up", "2026-01-31", "2026-01-31T09:00:00", "2999-01-31T09:00:00Z"],
  };
  for (const [name, values] of Object.entries(wrong)) {
    for (const value of values) {
      const text = await refusal(startHosted, { ...HOSTED_ENV, [name]: value });
      assert.match(text, new RegExp(`\n  ${name} [^\n]+\nfix: `), name);
      assert.equal(text.split("\n").length, 3, text);
      assert.doesNotMatch(text, /made.up/);
      assertNoSecret(text);
      if (name !== "FLOW_DASHBOARD_PUSH_TOKEN") assert.equal(await refusal(startDashboard, { ...HOSTED_ENV, AUTH_MODE: "google", [name]: value }), text);
    }
  }
  for (const mode of ["off", "none"]) assert.match(await refusal(startHosted, { ...HOSTED_ENV, AUTH_MODE: mode }), /\n {2}AUTH_MODE is not google: a hosted dashboard always has the sign-in\n/);
  assert.match(await refusal(startDashboard, { AUTH_MODE: "Google" }), /^flow dashboard: AUTH_MODE is neither google nor off\nfix: /);
});

// protects: AC10: an AUTH_SESSION_NOT_BEFORE more than 60 seconds ahead is refused at the start as "in the future", without the value; the present and a clock that is a minute behind are accepted
// fails_when: a server starts on which every sign-in succeeds and its session is refused on the next request
// no_claim: that a session signed within those 60 seconds holds
test("AUTH_SESSION_NOT_BEFORE in the future is refused", () => {
  const now = Date.parse("2026-10-26T09:00:00Z");
  const problems = (value) => readSignIn({ ...HOSTED_ENV, AUTH_SESSION_NOT_BEFORE: value }, now).problems;
  for (const value of ["2026-10-26T09:01:01Z", "2026-10-26T10:00:00+00:00", "2027-01-31T09:00:00Z"]) assert.deepEqual(problems(value), ["AUTH_SESSION_NOT_BEFORE is in the future"], value);
  for (const value of ["2026-01-31T09:00:00Z", "2026-10-26T09:00:00Z", "2026-10-26T09:01:00Z", "2026-10-26T11:00:00+02:00"]) assert.deepEqual(problems(value), [], value);
});

// protects: AC11: a cookie counts only as this server signed it, for the purpose it was signed for, for 90 days, not before AUTH_SESSION_NOT_BEFORE, and while its address is on the list
// fails_when: a changed address, date or signature, a state cookie, an old session or a removed address gets in
// no_claim: that the secret is a good one
test("a session is signed, ends after 90 days and needs an address on the list", () => {
  const { config } = readSignIn(HOSTED_ENV);
  const now = Date.parse("2026-10-26T09:00:00Z");
  const good = sign("session", "ada@example.com", now - DAY, SECRET);
  const read = (value, settings = config, at = now) => readSession(`other=1; flow_session=${value}`, settings, at);
  assert.deepEqual(read(good), { email: "ada@example.com", issuedAt: now - DAY });
  assert.deepEqual(read(sign("session", "grace@example.com", now, SECRET))?.email, "grace@example.com");

  const [purpose, value, issuedAt, mac] = good.split("|");
  const forged = [
    [purpose, encodeURIComponent("grace@example.com"), issuedAt, mac],
    [purpose, value, String(now), mac],
    [purpose, value, issuedAt, `${mac.slice(0, -2)}xx`],
    [purpose, value, issuedAt, ""],
    [purpose, value, issuedAt],
    [purpose, value, issuedAt, mac, ""],
  ].map((parts) => parts.join("|"));
  for (const wrong of [...forged, "", "|||", sign("state", "ada@example.com", now, SECRET), sign("session", "ada@example.com", now, `${SECRET}x`)]) assert.equal(read(wrong), null, wrong);
  assert.equal(readSession(undefined, config, now), null);

  assert.ok(read(good, config, now - DAY + 90 * DAY - 1));
  assert.equal(read(good, config, now - DAY + 90 * DAY), null);
  const { config: later } = readSignIn({ ...HOSTED_ENV, AUTH_SESSION_NOT_BEFORE: "2026-10-26T09:00:00Z" }, now);
  assert.equal(read(good, later), null);
  assert.ok(read(sign("session", "ada@example.com", now, SECRET), later));
  const { config: without } = readSignIn({ ...HOSTED_ENV, AUTH_ALLOWED_EMAILS: "grace@example.com" });
  assert.equal(read(good, without), null);

  // A value cannot add a field of its own.
  assert.deepEqual(verify(sign("state", "a|b; c", 5, SECRET), "state", SECRET), { value: "a|b; c", issuedAt: 5 });
});

// protects: AC11: an allowed address (in any case) gets a session and the page; Google is asked for openid and email only, with the state of the browser's own cookie; the code goes to Google with the client secret, and the cookies are HttpOnly, Secure and SameSite=Lax. AC17: the log names no address, code or token
// fails_when: a sign-in ends without a session, or a cookie can be read by a script or sent over http
// no_claim: that Google's real endpoints answer like the fake (the owner's live check)
test("an allowed address signs in and sees the page", async (t) => {
  const google = fakeGoogle();
  const { port, lines } = await start(t, { google });
  const away = await get(port, "/auth/google");
  assert.equal(away.status, 302);
  const url = new URL(away.headers.location);
  assert.equal(`${url.origin}${url.pathname}`, "https://accounts.google.com/o/oauth2/v2/auth");
  const { state, ...query } = Object.fromEntries(url.searchParams);
  assert.deepEqual(query, { client_id: "made-up-client-id", redirect_uri: HOSTED_ENV.AUTH_REDIRECT_URI, response_type: "code", scope: "openid email", prompt: "select_account" });
  const stateCookie = cookiesOf(away).flow_oauth_state;
  assert.match(stateCookie, /; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
  assert.notEqual(new URL((await get(port, "/auth/google")).headers.location).searchParams.get("state"), state);

  const back = await get(port, `/auth/google/callback?code=made-up-code&state=${state}`, pairOf(stateCookie));
  assert.deepEqual([back.status, back.headers.location], [302, "/"]);
  assert.match(cookiesOf(back).flow_oauth_state, /^flow_oauth_state=;.*Max-Age=0$/);
  assert.match(cookiesOf(back).flow_session, /; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=7776000$/);
  const [exchange, person] = google.calls;
  assert.deepEqual(Object.fromEntries(exchange.options.body), { grant_type: "authorization_code", code: "made-up-code", client_id: "made-up-client-id", client_secret: "made-up-client-secret", redirect_uri: HOSTED_ENV.AUTH_REDIRECT_URI });
  for (const { options } of google.calls) assert.equal(options.redirect, "manual"); // never followed: they carry the secret and the token
  assert.equal(person.options.headers.Authorization, "Bearer made-up-access-token");

  const page = await get(port, "/", pairOf(cookiesOf(back).flow_session));
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>Sessions<\/title>/);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^sign-in: [\w-]{12}$/);
  assertNoSecret(lines.join("\n"));
});

// One sign-in that must fail: back on /login with this message, no session, the state
// cookie gone and one log line, without a secret. Returns how often Google was asked.
async function assertRefused(t, what, message, { answers = {}, ...way } = {}, logged) {
  const google = fakeGoogle(answers);
  const { port, lines } = await start(t, { google });
  const back = await signIn(port, way);
  assert.deepEqual([back.status, back.headers.location], [302, `/login?message=${message}`], what);
  assert.equal(cookiesOf(back).flow_session, undefined, what);
  assert.match(cookiesOf(back).flow_oauth_state, /Max-Age=0$/, what);
  assert.equal(lines.length, 1, what);
  assert.match(lines[0], logged, what);
  assertNoSecret(lines.join("\n"));
  return google.calls.length;
}

// protects: AC11: a missing, foreign, forged or old state, a cancelled sign-in, a failed exchange, an unverified address (also the text "true") and an address that is not on the list each end on /login with their own fixed message and without a session. AC17 for the log lines of all of them
// fails_when: one of them gets a session, a reason from outside reaches the page, or the log names an address
// no_claim: —
test("every failed sign-in ends on /login with its message and no session", async (t) => {
  const refused = (...args) => assertRefused(t, ...args);
  const old = sign("state", "abc", Date.now() - 10 * 60_000, SECRET);
  const state = /^sign-in failed: the state is missing, old or another one$/;
  assert.equal(await refused("another state", "expired", { state: "abc" }, state), 0);
  assert.equal(await refused("no cookie", "expired", { cookie: "" }, state), 0);
  assert.equal(await refused("an old state", "expired", { state: "abc", cookie: `flow_oauth_state=${old}` }, state), 0);
  assert.equal(await refused("a session as state", "expired", { state: "abc", cookie: `flow_oauth_state=${sign("session", "abc", Date.now(), SECRET)}` }, state), 0);

  assert.equal(await refused("cancelled", "google", { query: "error=access_denied" }, /^sign-in failed: Google sent no code$/), 0);
  await refused("a refused code", "google", { answers: { token: () => json(400, { error: "invalid_grant" }) } }, /^sign-in failed: the code exchange: Google answered 400 invalid_grant$/);
  await refused("an odd error", "google", { answers: { token: () => json(500, { error: "made-up-code <b>" }) } }, /^sign-in failed: the code exchange: Google answered 500$/);
  const down = () => {
    throw Object.assign(new TypeError("made-up-access-token"), { cause: { code: "ECONNREFUSED" } });
  };
  await refused("Google is down", "google", { answers: { person: down } }, /^sign-in failed: the address request: ECONNREFUSED$/);
  for (const email_verified of [false, "true", undefined]) {
    await refused("an unverified address", "google", { answers: { person: () => json(200, { email: "ada@example.com", email_verified }) } }, /^sign-in failed: Google has not verified the address of this account$/);
  }
  await refused("not on the list", "not-listed", { answers: { person: () => json(200, { email: "eve@example.com", email_verified: true }) } }, /^sign-in refused: [\w-]{12} is not on the list$/);
});

// protects: AC11: an answer from Google that is not the expected JSON ends on /login with "Google did not complete the sign-in", from the code exchange and from the address request alike: an HTML page (error or not), JSON null, a redirect, JSON without an error word, without the token or the address, and a connection that breaks or times out after the status. The log line names the status, never "undefined"
// fails_when: a visitor gets the bare 500 page, the address is asked for without a token, or the log does not say what Google answered
// no_claim: that Google ever answers like this
test("an answer from Google that is not the expected JSON ends on /login", async (t) => {
  const page = (status) => new Response("<html>made-up-code ada@example.com</html>", { status, headers: { "Content-Type": "text/html" } });
  const breaksOff = (error) => new Response(new ReadableStream({ pull: (controller) => controller.error(error) }));
  const answers = [
    [() => page(502), "Google answered 502 without JSON"],
    [() => page(200), "Google answered 200 without JSON"],
    [() => json(500, null), "Google answered 500 without JSON"],
    [() => json(200, null), "Google answered 200 without JSON"],
    [() => new Response(null, { status: 302, headers: { Location: "https://made-up.example/" } }), "Google answered 302 without JSON"],
    [() => json(500, {}), "Google answered 500"],
    [() => json(400, { error: { message: "made-up-code" } }), "Google answered 400"],
    [() => breaksOff(new DOMException("late", "TimeoutError")), "no answer in time"],
    [() => breaksOff(Object.assign(new TypeError("made-up-access-token"), { cause: { code: "UND_ERR_SOCKET" } })), "UND_ERR_SOCKET"],
  ];
  const token = [...answers, [() => json(200, {}), "Google answered 200 without access_token"], [() => json(200, { access_token: 5 }), "Google answered 200 without access_token"], [() => json(200, { access_token: "" }), "Google answered 200 without access_token"]];
  const person = [...answers, [() => json(200, { email_verified: true }), "Google answered 200 without email"], [() => json(200, { email: "", email_verified: true }), "Google answered 200 without email"]];
  // The first request fails: the second one, which would carry the token, is not sent.
  for (const [answer, line] of token) assert.equal(await assertRefused(t, line, "google", { answers: { token: answer } }, new RegExp(`^sign-in failed: the code exchange: ${line}$`)), 1);
  for (const [answer, line] of person) assert.equal(await assertRefused(t, line, "google", { answers: { person: answer } }, new RegExp(`^sign-in failed: the address request: ${line}$`)), 2);
});

// protects: the sign-in page: the mock's words, one of the four fixed messages by its key, and nothing for another key; signing out clears the cookie and says so
// fails_when: a link can put words of its own on the page, or a signed-out browser keeps its session
// no_claim: how it looks (QA); a control for signing out (the page has none yet)
test("/login shows only its own messages, and signing out clears the session", async (t) => {
  const { port } = await start(t);
  const plain = await get(port, "/login");
  assert.equal(plain.status, 200);
  assert.match(plain.headers["content-type"], /^text\/html/);
  assert.match(plain.body, /<a href="\/auth\/google">Sign in with Google<\/a>/);
  assert.match(plain.body, /Read only\. Nothing here can start, stop or message a session\./);
  assert.doesNotMatch(plain.body, /role="alert"|<!--/);
  const texts = {
    "not-listed": "This Google account is not on the list. Sign in with the exact address the operator listed.",
    expired: "The sign-in expired or was opened in another tab. Try again.",
    google: "Google did not complete the sign-in. Try again; if it keeps failing, the operator should check the server log.",
    "signed-out": "You signed out.",
  };
  for (const [key, text] of Object.entries(texts)) assert.ok((await get(port, `/login?message=${key}`)).body.includes(`">${text}</p>`), key);
  for (const key of ["made-up", "constructor", "%3Cb%3E", "%zz"]) assert.equal((await get(port, `/login?message=${key}`)).body, plain.body, key);

  const out = await request(port, "/auth/logout", { method: "POST", headers: { Cookie: sessionOf("ada@example.com") } });
  assert.deepEqual([out.status, out.headers.location], [302, "/login?message=signed-out"]);
  assert.match(cookiesOf(out).flow_session, /^flow_session=;.*Max-Age=0$/);
  const byLink = await get(port, "/auth/logout", sessionOf("ada@example.com"));
  assert.deepEqual([byLink.status, byLink.headers.allow, byLink.headers["set-cookie"]], [405, "POST", undefined]);
});

// protects: AC12: without a session only /login, /app.css, the two Google routes and /healthz answer; every other route is a redirect to /login (page) or 401 (data) and holds no data, /api/push included without a token. The same wall stands in front of a local server with AUTH_MODE=google, which also accepts the host name of AUTH_REDIRECT_URI and no other. A hosted server answers /healthz under any Host
// fails_when: a route is served past the wall, or a tunnel's name is refused
// no_claim: the tunnel itself
test("the wall: what answers without a session, hosted and local", async (t) => {
  for (const how of ["hosted", "local"]) {
    const { port } = await start(t, { how });
    const headers = { Host: "dash.example" };
    for (const route of ["/login", "/app.css", "/healthz"]) assert.equal((await get(port, route, null, headers)).status, 200, `${how} ${route}`);
    assert.match((await get(port, "/auth/google", null, headers)).headers.location, /^https:\/\/accounts\.google\.com\//);
    assert.equal((await get(port, "/auth/google/callback", null, headers)).headers.location, "/login?message=expired");

    const forged = sessionOf("ada@example.com", 0, "another-secret-another-secret-another");
    for (const cookie of [null, forged, sessionOf("eve@example.com"), sessionOf("ada@example.com", 90 * DAY)]) {
      for (const route of ["/", "/?a=/login", "/app.js", "/view.mjs", "/login.html", "/login/", "/nothing", "/auth/logout", "/app.css/"]) {
        const answer = await get(port, route, cookie, headers);
        assert.deepEqual([answer.status, answer.headers.location, answer.body], [302, "/login", ""], `${how} ${route}`);
      }
      for (const route of ["/api/status", "/api/tree", "/api/push", "/api/nothing"]) {
        const answer = await get(port, route, cookie, headers);
        assert.deepEqual([answer.status, answer.body], [401, '{"error":"not signed in"}'], `${how} ${route}`);
      }
    }
    // A local server takes no push at all.
    assert.equal((await request(port, "/api/push", { method: "POST", headers, body: "{}" })).status, how === "hosted" ? 401 : 405);

    for (const route of ["/", "/app.js", "/view.mjs", "/api/status"]) assert.equal((await get(port, route, sessionOf("ada@example.com"), headers)).status, 200, `${how} ${route}`);
    assert.equal((await get(port, "/healthz", null, { Host: "10.1.2.3:8080" })).status, how === "hosted" ? 200 : 403);
    assert.equal((await get(port, "/healthz", null, { Host: "DASH.example:443" })).status, 200);
  }
});

// protects: a session in use is signed again once a day, so its 90 days start over; a younger one is left alone
// fails_when: someone who opens the page every day is signed out after 90 days
// no_claim: —
test("a session in use is renewed once a day", async (t) => {
  const { port } = await start(t);
  assert.equal((await get(port, "/api/status", sessionOf("ada@example.com", 23 * HOUR))).headers["set-cookie"], undefined);
  const answer = await get(port, "/api/status", sessionOf("ada@example.com", 25 * HOUR));
  assert.equal(answer.status, 200);
  const renewed = pairOf(cookiesOf(answer).flow_session).slice("flow_session=".length);
  const { value, issuedAt } = verify(renewed, "session", SECRET);
  assert.equal(value, "ada@example.com");
  assert.ok(Date.now() - issuedAt < 60_000);
});

// protects: the sign-in routes answer 30 requests a minute per address (the first one of X-Forwarded-For), all routes together, and 429 after that; another address and the rest of the server are not affected
// fails_when: someone can hammer Google through this server without end
// no_claim: that an address cannot be made up: it can
test("the sign-in routes are limited per address", async (t) => {
  const { port } = await start(t);
  const from = (address, route = "/login") => get(port, route, null, { "X-Forwarded-For": address });
  for (let count = 1; count <= 30; count++) assert.equal((await from("192.0.2.1, 10.0.0.1", count % 2 ? "/login" : "/auth/google")).status < 400, true, String(count));
  const over = await from("192.0.2.1, 10.0.0.2");
  assert.deepEqual([over.status, over.headers["retry-after"]], [429, "60"]);
  assert.equal((await from("192.0.2.2")).status, 200);
  assert.equal((await from("192.0.2.1", "/healthz")).status, 200);
  assert.equal((await from("192.0.2.1", "/")).status, 302);
});
