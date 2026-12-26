// flow dashboard plist and flow dashboard install (lib/dashboard/agent.mjs), run from
// checkout copies with a temp HOME. No test installs, loads or runs a LaunchAgent.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ROOT, assertRefusal, setup } from "./helpers.mjs";

const LABEL = "com.product-dev-flow.dashboard";

// A copy of the CLI at <root>/<relative>, so the commands can be tested from a main
// checkout and from a session worktree wherever this repo sits. HOME is a temp dir.
function checkout(ctx, relative) {
  const dir = path.join(ctx.root, relative);
  for (const sub of ["bin", "lib", "templates"]) fs.cpSync(path.join(ROOT, sub), path.join(dir, sub), { recursive: true });
  const home = path.join(ctx.root, "home");
  fs.mkdirSync(home, { recursive: true });
  return {
    dir,
    home,
    run(args, extraEnv = {}) {
      const env = { ...ctx.env, HOME: home, ...extraEnv };
      for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
      const result = spawnSync(process.execPath, [path.join(dir, "bin", "flow.mjs"), "dashboard", ...args], { env, encoding: "utf8", timeout: 120_000 });
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  };
}

const stringsOf = (plist) => [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((match) => match[1]);

// plutil is macOS only; CI runs elsewhere.
function assertValidPlist(text) {
  const lint = spawnSync("plutil", ["-lint", "-"], { input: text, encoding: "utf8" });
  if (lint.error?.code !== "ENOENT") assert.equal(lint.status, 0, lint.stdout + lint.stderr);
}

// protects: AC16: flow dashboard plist renders the label, an absolute node, `<repo>/bin/flow.mjs dashboard --restart-on-update` (with --port when given) without a shell, KeepAlive, RunAtLoad, a 10 s throttle, the log under HOME, and FLOW_STATE and FLOW_DASHBOARD_CONFIG when set; FLOW_CLAUDE, set in this shell, stays out; no placeholder and no ~ is left
// fails_when: launchd would get a bare command name, another option or port, a ~ it does not expand, or a server that ends for good or reads another state dir than this shell's flow
// no_claim: that launchd starts it (the owner's install shows that)
test("flow dashboard plist renders absolute paths, the port and the environment", (t) => {
  const ctx = setup(t);
  const main = checkout(ctx, "main-checkout");
  const config = path.join(ctx.root, "a & b.json");
  const result = main.run(["plist", "--port", "4681"], { FLOW_DASHBOARD_CONFIG: config });
  assert.equal(result.status, 0, result.stderr);
  const plist = result.stdout;
  assert.doesNotMatch(plist, /~|\{\{|—|FLOW_CLAUDE/);
  const strings = stringsOf(plist);
  assert.equal(strings[0], LABEL);
  assert.ok(path.isAbsolute(strings[1]) && fs.existsSync(strings[1]), `node: ${strings[1]}`);
  const log = `${main.home}/Library/Logs/flow-dashboard.log`;
  assert.deepEqual(strings.slice(2), [`${main.dir}/bin/flow.mjs`, "dashboard", "--restart-on-update", "--port", "4681", ctx.state, config.replace("&", "&amp;"), log, log]);
  assert.match(plist, /<key>EnvironmentVariables<\/key>\s*<dict>\s*<key>FLOW_STATE<\/key><string>[^<]*<\/string>\s*<key>FLOW_DASHBOARD_CONFIG<\/key>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.match(plist, /<key>ThrottleInterval<\/key><integer>10<\/integer>/);
  assertValidPlist(plist);
});

// protects: AC16: without a port and without the two variables the plist passes --restart-on-update alone, has no environment dict and is still valid
// fails_when: an empty dict, a placeholder dash, a stray --port or an invalid plist is rendered for the normal install
// no_claim: —
test("flow dashboard plist has no port and no environment when nothing is set", (t) => {
  const ctx = setup(t);
  const main = checkout(ctx, "main-checkout");
  // Outside the test context, as the owner runs it: there flow needs no FLOW_STATE.
  const result = main.run(["plist"], { FLOW_STATE: undefined, FLOW_DASHBOARD_CONFIG: undefined, NODE_TEST_CONTEXT: undefined });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /<key>EnvironmentVariables|—|~|\{\{/);
  assert.deepEqual(stringsOf(result.stdout).slice(3, -2), ["dashboard", "--restart-on-update"]);
  assertValidPlist(result.stdout);
});

// protects: AC16: with no node on PATH, plist and install use the running node and say so in one stderr line
// fails_when: the plist gets an empty or bare node, or the owner is not told that an upgrade may delete that path
// no_claim: —
test("flow dashboard plist and install fall back to the running node with a warning", (t) => {
  const ctx = setup(t);
  const main = checkout(ctx, "main-checkout");
  for (const word of ["plist", "install"]) {
    const result = main.run([word], { PATH: "" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, `node is not on PATH; the plist uses ${process.execPath}, which a node upgrade may delete\n`);
    if (word === "plist") assert.equal(stringsOf(result.stdout)[1], process.execPath);
    else assert.ok(result.stdout.includes(`'${process.execPath}' '${main.dir}/bin/flow.mjs' dashboard plist > `), result.stdout);
  }
});

// protects: AC16: plist and install refuse a session worktree with a fix that names the main checkout, the same command and the same port; they refuse a relative path, a port that is none or changes at every start, an option that is not theirs and a further word; a refusal prints nothing to paste
// fails_when: a plist or install lines that break later are printed, or the fix names the worktree or drops the port
// no_claim: other checkouts that might be removed later
test("flow dashboard plist and install refuse what would break later", (t) => {
  const ctx = setup(t);
  const main = checkout(ctx, "main-checkout");
  const lane = checkout(ctx, path.join("main-checkout", ".claude", "worktrees", "pro-80-build"));
  const refused = (result, expected) => {
    assertRefusal(result, expected);
    assert.equal(result.stdout, "", "printed nothing to paste");
  };
  for (const word of ["plist", "install"]) {
    for (const [key, value] of [["FLOW_DASHBOARD_CONFIG", "dashboard.json"], ["FLOW_DASHBOARD_CONFIG", "~/dashboard.json"], ["FLOW_STATE", "state"]]) {
      refused(main.run([word], { [key]: value }), { first: new RegExp(`^flow dashboard: ${key} is ".*", a relative path`), fix: /^fix: export an absolute path$/ });
    }
    refused(main.run([word, "--port", "99999"]), { first: /^flow dashboard: --port "99999" is not a port number$/ });
    refused(main.run([word, "--port", "0"]), { first: /^flow dashboard: --port 0 is a different port at every start$/ });
    refused(main.run([word, "--restart-on-update"]), { first: new RegExp(`^flow dashboard: --restart-on-update is not an option of flow dashboard ${word}`) });
    refused(main.run([word, "now"]), { first: /^flow dashboard: unexpected argument "now"$/ });

    for (const [port, words] of [[[], ""], [["--port", "4681"], " --port 4681"]]) {
      const result = lane.run([word, ...port]);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "", "printed nothing to paste");
      assert.equal(
        result.stderr,
        `flow dashboard: ${lane.dir} is a session worktree; a LaunchAgent rendered from it breaks when the worktree is removed\n` +
          `fix: node '${main.dir}/bin/flow.mjs' dashboard ${word}${words}   (from the main checkout ${main.dir})\n`,
      );
    }
  }
});

// protects: AC16: flow dashboard install prints the notes, then render, enable, bootstrap, the checks (/healthz on the right port) and the turn-off lines in that order, every path absolute; it installs nothing
// fails_when: a line is missing, out of order, for another port or holds a ~, a comment line sits in the paste block, or anything is written to HOME
// no_claim: that launchctl accepts the lines (the owner runs them)
test("flow dashboard install prints the owner's lines and installs nothing", (t) => {
  const ctx = setup(t);
  const main = checkout(ctx, "main-checkout");
  const job = `gui/${process.getuid()}/${LABEL}`;
  const target = `'${main.home}/Library/LaunchAgents/${LABEL}.plist'`;
  for (const [args, words, port] of [[[], "", 4680], [["--port", "4681"], " --port 4681", 4681]]) {
    const result = main.run(["install", ...args]);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /~/);
    assert.doesNotMatch(result.stdout, /^\s*#/m);
    const lines = result.stdout.split("\n");
    const render = lines.find((line) => line.endsWith(` '${main.dir}/bin/flow.mjs' dashboard plist${words} > ${target}`));
    assert.ok(render && path.isAbsolute(render.slice(1)), result.stdout);
    // Without the headings (they end with a colon) and the empty lines between the blocks.
    assert.deepEqual(lines.filter((line) => line !== "" && !line.endsWith(":")), [
      "Nothing was installed; run these yourself.",
      "Already installed? Run the turn-off lines below first.",
      "Is flow dashboard running in a terminal? Stop it first: it holds the port.",
      render,
      `launchctl enable ${job}`,
      `launchctl bootstrap gui/${process.getuid()} ${target}`,
      `curl -fsS --retry 5 --retry-connrefused http://127.0.0.1:${port}/healthz`,
      `launchctl print ${job}`,
      `tail -n 20 '${main.home}/Library/Logs/flow-dashboard.log'`,
      `launchctl bootout ${job}`,
      `launchctl disable ${job}`,
    ]);
    assert.deepEqual(fs.readdirSync(main.home), []);
  }
});
