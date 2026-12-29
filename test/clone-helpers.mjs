// A temp clone of this repo's own code with a temp bare origin, for the tests of flow
// update and the keeper's update step: both act on the checkout their file sits in, so
// the tests run copies of them and never the ones in this repo.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { FIXED_NOW, ROOT, gitIn, setup } from "./helpers.mjs";

const COPIED = ["bin", "keeper", "lib", "roles", "templates", "playbooks/example"];
export const LIVE_NAMES = ["P-X-1·X-1 Pull, refresh: done", "(P) Releases P-X-1"];

// What a world consists of, below its root. FILES_WITH_PATHS hold the root's path.
const PARTS = ["state", "playbooks", "clone", "origin.git", "work"];
const FILES_WITH_PATHS = ["playbooks/test/config.json", "clone/.git/config", "work/.git/config", "state/sessions/x-1-build/card.md", "state/sessions/p-x-1/card.md"];

// Built once per test file and copied for each test: building it takes some 40 processes,
// which is seconds per test on a busy machine.
let template;
function buildTemplate() {
  const ctx = setup({ after: (remove) => process.on("exit", remove) });
  ctx.init();
  const { clone, origin, work } = placesIn(ctx.root);
  for (const dir of COPIED) fs.cpSync(path.join(ROOT, dir), path.join(clone, dir), { recursive: true });
  gitIn(clone, ["init", "-q", "-b", "main"]);
  gitIn(clone, ["add", "-A"]);
  gitIn(clone, ["commit", "-q", "-m", "base"]);
  gitIn(ctx.root, ["init", "-q", "--bare", "-b", "main", origin]);
  gitIn(clone, ["remote", "add", "origin", origin]);
  gitIn(clone, ["push", "-q", "-u", "origin", "main"]);
  gitIn(ctx.root, ["clone", "-q", origin, work]);
  setPlaybookIn(ctx, { repo: clone });

  const record = (slug, fields) => ({ slug, jobId: null, sessionId: null, parentSlug: null, parentName: null, initiative: null, project: "P-X-1", issue: null, model: "claude-opus-5-5", effort: "high", playbook: "test", worktree: slug, branch: null, pr: null, status: "running", orphanAlertedAt: null, cleanedAt: null, createdAt: FIXED_NOW, ...fields });
  ctx.seed({
    "projects/P-X-1/project.json": { id: "P-X-1", name: "Releases", initiative: null, phase: "running", playbook: "test", slug: "p-x-1" },
    // Two live sessions and an archived one, whose card no update may touch.
    "sessions/x-1-build/record.json": record("x-1-build", { name: LIVE_NAMES[0], role: "build", issue: "X-1" }),
    "sessions/p-x-1/record.json": record("p-x-1", { name: LIVE_NAMES[1], role: "project" }),
    "sessions/x-0-build/record.json": record("x-0-build", { name: "P-X-1·X-0 Old", role: "build", issue: "X-0", status: "archived", cleanedAt: FIXED_NOW }),
    "sessions/x-0-build/card.md": "the archived card\n",
  });
  const refreshed = spawnSync(process.execPath, [path.join(clone, "bin", "flow.mjs"), "refresh", "all"], { env: cloneEnv(ctx), encoding: "utf8" });
  assert.equal(refreshed.status, 0, refreshed.stderr);
  return ctx.root;
}

// work: where releases are made, like a session's worktree.
const placesIn = (root) => ({ clone: path.join(root, "clone"), origin: path.join(root, "origin.git"), work: path.join(root, "work") });

function setPlaybookIn(ctx, changes) {
  const file = path.join(ctx.playbooks, "test", "config.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...changes }, null, 2));
}

// The cards must come from the clone's own role briefs, as in real use.
function cloneEnv(ctx) {
  const env = { ...ctx.env };
  delete env.FLOW_ROLES;
  return env;
}

// on: whether keeperUpdate is set in config.json.
export function cloneWorld(t, { on = true } = {}) {
  template ??= buildTemplate();
  const ctx = setup(t);
  for (const part of PARTS) fs.cpSync(path.join(template, part), path.join(ctx.root, part), { recursive: true });
  for (const file of FILES_WITH_PATHS) {
    const text = fs.readFileSync(path.join(ctx.root, file), "utf8");
    fs.writeFileSync(path.join(ctx.root, file), text.replaceAll(template, ctx.root));
  }
  ctx.seed({ "config.json": { defaultPlaybook: "test", ...(on ? { keeperUpdate: true } : {}) } }, "world"); // commits the cards too
  const { clone, origin, work } = placesIn(ctx.root);
  const env = cloneEnv(ctx);

  const node = (script, args, extraEnv = {}) => {
    const result = spawnSync(process.execPath, [script, ...args], { env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 120_000 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const w = {
    ...ctx,
    clone,
    origin,
    work,
    flow: (args, { from = clone, env: extraEnv } = {}) => node(path.join(from, "bin", "flow.mjs"), args, extraEnv),
    // One keeper run; the lines of its update step only, without the time.
    keeper(args = [], { from = clone, env: extraEnv } = {}) {
      const result = node(path.join(from, "keeper", "flow-keeper.mjs"), args, extraEnv);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return updateLines(result.stdout);
    },
    // The same run while the test goes on; onOutput gets each piece of its log.
    keeperAsync(onOutput) {
      return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(clone, "keeper", "flow-keeper.mjs")], { env });
        let stdout = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
          onOutput(stdout);
        });
        child.on("close", () => resolve(updateLines(stdout)));
      });
    },
    setPlaybook: (changes) => setPlaybookIn(ctx, changes),
    // Commits these files on main in the work clone, pushes them and returns the commit.
    push(files) {
      for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
        fs.writeFileSync(path.join(work, file), text);
      }
      gitIn(work, ["add", "-A"]);
      gitIn(work, ["commit", "-q", "-m", `change ${Object.keys(files).join(", ")}`]);
      gitIn(work, ["push", "-q", "origin", "main"]);
      return gitIn(work, ["rev-parse", "HEAD"]).trim();
    },
    pushTag(tag, commit, { annotated = false } = {}) {
      gitIn(work, ["tag", ...(annotated ? ["-a", "-m", tag] : []), tag, commit]);
      gitIn(work, ["push", "-q", "origin", `refs/tags/${tag}`]);
    },
    // A release whose only change is the build brief, so the build session's card changes.
    release(tag, options) {
      const commit = w.push({ "roles/build.md": `The build brief of ${tag}.\n` });
      w.pushTag(tag, commit, options);
      return commit;
    },
    // A pending request as flow update request writes it, without its checks.
    seedRequest(tag, commit, fields = {}) {
      const request = { tag, commit, project: "P-X-1", playbook: "test", requestedAt: FIXED_NOW, status: "pending", ...fields };
      ctx.seed({ [`updates/${tag}.json`]: request }, `seed ${tag}`);
    },
    requestOf: (tag) => ctx.readJson(`updates/${tag}.json`),
    head: () => gitIn(clone, ["rev-parse", "HEAD"]).trim(),
    card: (slug) => fs.readFileSync(path.join(ctx.state, "sessions", slug, "card.md"), "utf8"),
    cards: () => ["x-1-build", "p-x-1", "x-0-build"].map(w.card),
  };
  return w;
}

function updateLines(stdout) {
  const lines = stdout.trim().split("\n").map((line) => line.replace(/^\[[^\]]+\] (\(dry run\) )?/, ""));
  return lines.filter((line) => /^update |^keeper run failed/.test(line));
}
