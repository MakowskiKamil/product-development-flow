// What the dashboard's server tests share: raw requests, waiting, the real command on a
// free port, and made-up values for the sign-in.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { FLOW } from "./helpers.mjs";

// One request, sent as written: fetch() would clean up a path like /../app.js.
export function request(port, route, { method = "GET", headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = http.request({ host: "127.0.0.1", port, path: route, method, headers, agent: false }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (text += chunk));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: text }));
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

export async function until(what, check, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`${what}: not within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// The real command on a free port. flow: another copy of bin/flow.mjs. out grows while it runs.
export async function startFlow(t, ctx, args = [], { flow = FLOW, env = {} } = {}) {
  const child = spawn(process.execPath, [flow, "dashboard", "--port", "0", ...args], { env: { ...ctx.env, ...env } });
  t.after(() => child.kill("SIGKILL"));
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => (out.stdout += chunk));
  child.stderr.on("data", (chunk) => (out.stderr += chunk));
  const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, ...out, at: Date.now() })));
  const match = await until("the start line", () => out.stdout.match(/^flow dashboard: http:\/\/localhost:(\d+)( \(behind the Google sign-in\))?\n/));
  return { child, port: Number(match[1]), exited, out };
}

// The six variables of a hosted dashboard, all made up.
export const HOSTED_ENV = {
  GOOGLE_CLIENT_ID: "made-up-client-id",
  GOOGLE_CLIENT_SECRET: "made-up-client-secret",
  AUTH_REDIRECT_URI: "https://dash.example/auth/google/callback",
  AUTH_ALLOWED_EMAILS: "ada@example.com, Grace@Example.com",
  AUTH_SESSION_SECRET: "made-up-session-secret-0123456789abcdef",
  FLOW_DASHBOARD_PUSH_TOKEN: "made-up-push-token-0123456789abcdefghij",
};

// AC17: none of the made-up secrets and no address in a text a server test produced.
export function assertNoSecret(text) {
  const values = [HOSTED_ENV.GOOGLE_CLIENT_SECRET, HOSTED_ENV.AUTH_SESSION_SECRET, HOSTED_ENV.FLOW_DASHBOARD_PUSH_TOKEN, "made-up-code", "made-up-access-token"];
  for (const value of values) assert.ok(!text.includes(value), `a secret in: ${text}`);
  assert.doesNotMatch(text, /@/, "an address in the text");
}
