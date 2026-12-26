// The dashboard's Google sign-in: who may see the page when it is reachable from the
// internet. A list of addresses, a round trip to Google, and a signed cookie; nothing is
// stored on the server.
//   readSignIn     the variables, checked
//   sign, verify   the signed cookie values
//   readSession    whose session a request carries, if any
//   createSignIn   the wall: the sign-in routes, and the check in front of every other one
//
// WHY the email is trusted without checking an ID token: this server asks Google for it
// itself, over HTTPS, with the client secret. No part of it passes through the browser.
//
// Log lines never hold an address, a code or a token.

import { createHmac, randomBytes } from "node:crypto";
import { HTML, TEXT, addressOf, createLimiter, fetchFailure, sameSecret, send, sendJson } from "./http.mjs";

const CALLBACK = "/auth/google/callback";
const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
const GOOGLE_MS = 10_000;

const SESSION_COOKIE = "flow_session";
const STATE_COOKIE = "flow_oauth_state";
const DAY_MS = 86_400_000;
const SESSION_MS = 90 * DAY_MS;
const STATE_MS = 10 * 60_000;
const REQUESTS_PER_MINUTE = 30;
const CLOCK_SLACK_MS = 60_000; // how far this machine's clock may be behind

// --- the variables ----------------------------------------------------------------------

const EMAIL = /^[^\s@]+@[^\s@]+$/;
const listOf = (text) => text.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);

function redirectProblem(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  const isRight = url?.protocol === "https:" && url.pathname === CALLBACK && !url.search && !url.hash && !url.username && !url.password;
  return isRight ? null : `is not https://<domain>${CALLBACK}`;
}

function emailsProblem(value) {
  const emails = listOf(value);
  if (!emails.length) return "names no address";
  return emails.every((email) => EMAIL.test(email)) ? null : "has an entry that is not an email address";
}

// With a time zone: without one the same text means another moment on another host.
// Not in the future: until then every new session would end right after its sign-in,
// without a message.
function momentProblem(value, now) {
  const isRight = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?(Z|[+-]\d\d:\d\d)$/.test(value) && !Number.isNaN(Date.parse(value));
  if (!isRight) return "is not a time like 2026-01-31T09:00:00Z";
  return Date.parse(value) > now + CLOCK_SLACK_MS ? "is in the future" : null;
}

const plainProblem = (value) => (/\s/.test(value) ? "contains a space or a line break" : null);
const sessionSecretProblem = (value) => (Buffer.byteLength(value) >= 32 ? null : "is shorter than 32 bytes");

// What is wrong with the variables, one line per name and never a value: values are
// secrets, and this text ends up in a host's log.
// checks: { <name>: (value) => what is wrong, or null }.
export function variableProblems(env, checks) {
  return Object.entries(checks).flatMap(([name, check]) => {
    const value = (env[name] ?? "").trim();
    const problem = value ? check(value) : "is not set";
    return problem ? [`${name} ${problem}`] : [];
  });
}

// { problems, config }: config is null when there is a problem.
export function readSignIn(env, now = Date.now()) {
  const problems = variableProblems(env, {
    GOOGLE_CLIENT_ID: plainProblem,
    GOOGLE_CLIENT_SECRET: plainProblem,
    AUTH_REDIRECT_URI: redirectProblem,
    AUTH_ALLOWED_EMAILS: emailsProblem,
    AUTH_SESSION_SECRET: sessionSecretProblem,
    ...(env.AUTH_SESSION_NOT_BEFORE?.trim() ? { AUTH_SESSION_NOT_BEFORE: (value) => momentProblem(value, now) } : {}), // the only optional one
  });
  if (problems.length) return { problems, config: null };
  const read = (name) => env[name].trim();
  return {
    problems,
    config: {
      clientId: read("GOOGLE_CLIENT_ID"),
      clientSecret: read("GOOGLE_CLIENT_SECRET"),
      redirectUri: read("AUTH_REDIRECT_URI"),
      hostName: new URL(read("AUTH_REDIRECT_URI")).hostname,
      allowed: new Set(listOf(read("AUTH_ALLOWED_EMAILS"))),
      sessionSecret: read("AUTH_SESSION_SECRET"),
      notBefore: env.AUTH_SESSION_NOT_BEFORE?.trim() ? Date.parse(read("AUTH_SESSION_NOT_BEFORE")) : 0,
    },
  };
}

// --- signed values ----------------------------------------------------------------------

const hmac = (text, secret) => createHmac("sha256", secret).update(text).digest("base64url");

// purpose|value|issuedAt|hmac. The purpose is signed too, so that a state cookie can
// never be handed in as a session. The value is encoded: it must not contain a "|".
export function sign(purpose, value, issuedAt, secret) {
  const text = `${purpose}|${encodeURIComponent(value)}|${issuedAt}`;
  return `${text}|${hmac(text, secret)}`;
}

// { value, issuedAt }, or null for anything this server did not sign for this purpose.
export function verify(signed, purpose, secret) {
  const parts = String(signed ?? "").split("|");
  if (parts.length !== 4 || parts[0] !== purpose) return null;
  if (!sameSecret(parts[3], hmac(parts.slice(0, 3).join("|"), secret))) return null;
  return { value: decodeURIComponent(parts[1]), issuedAt: Number(parts[2]) };
}

function readCookie(header, name) {
  const pair = String(header ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return pair?.slice(name.length + 1);
}

function cookie(name, value, maxAgeMs) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeMs / 1000}`;
}

// { email, issuedAt }, or null. The list is read on every request: an address taken off
// it is out at once, whatever its cookie says.
export function readSession(cookieHeader, config, now) {
  const session = verify(readCookie(cookieHeader, SESSION_COOKIE), "session", config.sessionSecret);
  if (!session) return null;
  if (now - session.issuedAt >= SESSION_MS || session.issuedAt < config.notBefore) return null;
  return config.allowed.has(session.value) ? { email: session.value, issuedAt: session.issuedAt } : null;
}

// --- the round trip to Google -----------------------------------------------------------

// A failure whose message may go into the log.
class SignInFailure extends Error {}

// The JSON object in a text, or null: an error page is HTML, and "null" is JSON too.
function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

// Google's answer, which has the text field named by `field`. Every other answer, and
// none, is a SignInFailure: it ends on /login, and the log says which one it was.
async function askGoogle(fetch, what, field, url, options) {
  let response;
  let text;
  try {
    // Not followed: the client secret and the token go to these two addresses only.
    response = await fetch(url, { ...options, redirect: "manual", signal: AbortSignal.timeout(GOOGLE_MS) });
    text = await response.text(); // in here: the connection can also break after the status
  } catch (error) {
    throw new SignInFailure(`${what}: ${fetchFailure(error)}`);
  }
  const body = parseObject(text);
  const failure = (why) => new SignInFailure(`${what}: Google answered ${response.status}${why}`);
  if (!body) throw failure(" without JSON");
  // Google's own word for it, such as redirect_uri_mismatch, is what an operator needs.
  if (!response.ok) throw failure(typeof body.error === "string" && /^[a-z_]{1,40}$/.test(body.error) ? ` ${body.error}` : "");
  if (typeof body[field] !== "string" || !body[field]) throw failure(` without ${field}`);
  return body;
}

// The verified address behind a code from Google.
async function emailFor(code, config, fetch) {
  const token = await askGoogle(fetch, "the code exchange", "access_token", TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: config.redirectUri }),
  });
  const person = await askGoogle(fetch, "the address request", "email", USERINFO_URL, { headers: { Authorization: `Bearer ${token.access_token}` } });
  // Exactly true: some providers send the text "false", which would count as yes.
  if (person.email_verified !== true) throw new SignInFailure("Google has not verified the address of this account");
  return person.email.toLowerCase();
}

// --- the wall ---------------------------------------------------------------------------

// Everything /login can say. The address bar only holds the key, so no link can put
// other words on this page.
const MESSAGES = new Map([
  ["not-listed", "This Google account is not on the list. Sign in with the exact address the operator listed."],
  ["expired", "The sign-in expired or was opened in another tab. Try again."],
  ["google", "Google did not complete the sign-in. Try again; if it keeps failing, the operator should check the server log."],
  ["signed-out", "You signed out."],
]);

function loginBody(template, key) {
  const text = MESSAGES.get(key);
  const kind = key === "signed-out" ? "message quiet" : "message";
  return template.replace("<!-- message -->", () => (text ? `<p role="alert" class="${kind}">${text}</p>` : ""));
}

// Returns wall(request, response, route) for createHandler(): it answers the sign-in
// routes and every request without a session, and returns true when it did.
// loginPage: the text of login.html.
export function createSignIn({ config, loginPage, fetch = globalThis.fetch, now = Date.now, log = console.log }) {
  const limiter = createLimiter({ max: REQUESTS_PER_MINUTE, now });
  const redirect = (response, to, cookies = []) => send(response, 302, TEXT, "", { Location: to, ...(cookies.length ? { "Set-Cookie": cookies } : {}) });
  // Tells one person from another in the log, and only the holder of the secret whom.
  const nameless = (email) => hmac(`log|${email}`, config.sessionSecret).slice(0, 12);
  const sessionCookie = (email) => cookie(SESSION_COOKIE, sign("session", email, now(), config.sessionSecret), SESSION_MS);

  function showLogin(request, response, query) {
    send(response, 200, HTML, loginBody(loginPage, query.get("message")));
  }

  // The state ties the answer to the browser that asked: without it a link could sign a
  // visitor in with somebody else's code.
  function toGoogle(request, response) {
    const state = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: "code",
      scope: "openid email",
      state,
      prompt: "select_account", // else a browser with one account could never try another
    });
    redirect(response, `${AUTHORIZE_URL}?${query}`, [cookie(STATE_COOKIE, sign("state", state, now(), config.sessionSecret), STATE_MS)]);
  }

  async function fromGoogle(request, response, query) {
    const back = (message) => redirect(response, `/login?message=${message}`, [cookie(STATE_COOKIE, "", 0)]);
    const state = verify(readCookie(request.headers.cookie, STATE_COOKIE), "state", config.sessionSecret);
    if (!state || now() - state.issuedAt >= STATE_MS || !sameSecret(state.value, query.get("state"))) {
      log("sign-in failed: the state is missing, old or another one");
      return back("expired");
    }
    let email;
    try {
      if (!query.get("code")) throw new SignInFailure("Google sent no code"); // also: the person pressed Cancel
      email = await emailFor(query.get("code"), config, fetch);
    } catch (error) {
      if (!(error instanceof SignInFailure)) throw error;
      log(`sign-in failed: ${error.message}`);
      return back("google");
    }
    if (!config.allowed.has(email)) {
      log(`sign-in refused: ${nameless(email)} is not on the list`);
      return back("not-listed");
    }
    log(`sign-in: ${nameless(email)}`);
    return redirect(response, "/", [cookie(STATE_COOKIE, "", 0), sessionCookie(email)]);
  }

  function signOut(request, response) {
    redirect(response, "/login?message=signed-out", [cookie(SESSION_COOKIE, "", 0)]);
  }

  const routes = new Map([
    ["GET /login", showLogin],
    ["GET /auth/google", toGoogle],
    [`GET ${CALLBACK}`, fromGoogle],
    ["POST /auth/logout", signOut],
  ]);

  return async function wall(request, response, route) {
    const answer = routes.get(`${request.method} ${route}`);
    if (answer) {
      if (limiter.hit(addressOf(request))) send(response, 429, TEXT, "too many requests, try again in a minute\n", { "Retry-After": "60" });
      else await answer(request, response, new URL(request.url, "http://localhost").searchParams);
      return true;
    }
    // The sign-in page needs its style before anyone is signed in; the file says nothing.
    if (route === "/app.css") return false;

    const session = readSession(request.headers.cookie, config, now());
    if (!session) {
      if (route.startsWith("/api/")) sendJson(response, 401, { error: "not signed in" });
      else redirect(response, "/login");
      return true;
    }
    // In use, so it does not end after 90 days: a new cookie once a day.
    if (now() - session.issuedAt >= DAY_MS) response.setHeader("Set-Cookie", sessionCookie(session.email));
    return false;
  };
}
