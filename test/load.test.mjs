// The machine load log (lib/load.mjs, `flow load`): the counting and parsing functions on
// fixture text, the sampler through the CLI with a temp state dir, and the printed
// LaunchAgent lines from checkout copies. No test installs, loads or runs a LaunchAgent.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { COLUMNS, countProcesses, csvLine, parseLog, parsePeriod, parseSwap, parseVmStat, quantile, sample, sessionCounts } from "../lib/load.mjs";
import { ROOT, assertRefusal, setup } from "./helpers.mjs";

const HEADER = "time,load1,load5,load15,swapMB,freeMB,browsers,playwright,unitTests,build,review,qa,coord";
const NOW = "2026-12-16T08:19:00Z";
const WORDS = /^fix: periods: today \| yesterday \| <n>d \| YYYY-MM-DD \| YYYY-MM \| YYYY-MM-DD\.\.YYYY-MM-DD; commands: sample \| plist \| install$/;

// setup() plus the load log: ctx.load is the dir next to the temp state dir.
function world(t) {
  const ctx = setup(t);
  ctx.init();
  ctx.env.FLOW_NOW = NOW;
  ctx.load = path.join(ctx.root, "load");
  ctx.month = path.join(ctx.load, "2026-12.csv");
  ctx.lines = (file = ctx.month) => fs.readFileSync(file, "utf8").split("\n");
  // The last sample as { column: cell }.
  ctx.last = () => {
    const cells = ctx.lines().at(-2).split(",");
    assert.equal(cells.length, 13);
    return Object.fromEntries(COLUMNS.map((column, index) => [column, cells[index]]));
  };
  return ctx;
}

// --- rule 1: the sampler ---------------------------------------------------------------

// protects: AC1: flow load sample creates <state dir>/../load/<YYYY-MM>.csv with the header and one line of 13 fields; a second run appends one line and no second header; nothing changes in the state dir (no file, no commit); without a failed reading it prints nothing
// fails_when: the log goes into the state dir, the header repeats or differs from the spec's, a sample has another number of fields, or the sampler commits
// no_claim: the values: the live ps counts include the test runner itself, and Linux has no swap or free reading, so only the field count is checked
test("flow load sample writes the header once and one line per run, outside the state dir", (t) => {
  const ctx = world(t);
  const before = { commits: ctx.commits(), entries: fs.readdirSync(ctx.state).sort() };
  for (const count of [1, 2]) {
    const result = ctx.run(["load", "sample"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    if (process.platform === "darwin") assert.equal(result.stderr, "");
    const lines = ctx.lines();
    assert.equal(lines[0], HEADER);
    assert.equal(lines.length, count + 2); // header, samples, the empty rest after the last newline
    assert.equal(lines.at(-1), "");
    for (const line of lines.slice(1, -1)) assert.equal(line.split(",").length, 13, line);
  }
  assert.deepEqual(fs.readdirSync(ctx.load), ["2026-12.csv"]);
  assert.deepEqual(ctx.commits(), before.commits);
  assert.deepEqual(fs.readdirSync(ctx.state).sort(), before.entries);
  assert.equal(ctx.untracked(), "");
});

// protects: AC1: a file that holds only the header gets no second one, a 0-byte file gets the header, and a last line cut off without a newline does not swallow the next sample
// fails_when: the header is written twice or not at all, or a sample is glued to a partial line (both would be lost, and after a bare header every later run would refuse the file)
// no_claim: two samplers at the same instant (launchd never starts two)
test("flow load sample continues header-only, empty and cut-off files", (t) => {
  const ctx = world(t);
  fs.mkdirSync(ctx.load);
  for (const [content, kept] of [
    [`${HEADER}\n`, [HEADER]],
    ["", [HEADER]],
    [HEADER, [HEADER]],
    [`${HEADER}\n2026-12-16T08:1`, [HEADER, "2026-12-16T08:1"]],
  ]) {
    fs.writeFileSync(ctx.month, content);
    const result = ctx.run(["load", "sample"]);
    assert.equal(result.status, 0, result.stderr);
    const lines = ctx.lines();
    assert.deepEqual(lines.slice(0, -2), kept, JSON.stringify(content));
    assert.match(lines.at(-2), /^2026-12-16T08:19:00Z,/);
    assert.equal(lines.at(-1), "");
  }
});

// protects: AC1: a month file whose first line is another header makes the run exit 1 with two lines (the file, how to move it aside) and stays as it was
// fails_when: a sample is appended under columns it does not match, the file is renamed or rewritten, or the run exits 0
// no_claim: that moving the file aside is the right answer for the owner
test("flow load sample refuses a file with another header", (t) => {
  const ctx = world(t);
  fs.mkdirSync(ctx.load);
  const old = "time,load1\n2026-12-01T00:00:00Z,1.00\n";
  fs.writeFileSync(ctx.month, old);
  const result = ctx.run(["load", "sample"]);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, `load sample: ${ctx.month} has the header of another flow version\nfix: move it aside (mv ${ctx.month} ${ctx.month}.old)\n`);
  assert.equal(fs.readFileSync(ctx.month, "utf8"), old);
  assert.deepEqual(fs.readdirSync(ctx.load), ["2026-12.csv"]);
});

// protects: AC2: the sample's time and its month file come from the same UTC instant; a new month starts a new file and leaves the old one
// fails_when: the time has another format, or the file is chosen by another clock or the local month
// no_claim: the real clock (FLOW_NOW pins it)
test("flow load sample files a sample under the UTC month of its time", (t) => {
  const ctx = world(t);
  assert.equal(ctx.run(["load", "sample"]).status, 0);
  assert.equal(ctx.last().time, NOW);
  // 00:30 UTC on January 1st is still December in New York.
  assert.equal(ctx.run(["load", "sample"], { FLOW_NOW: "2027-01-01T00:30:00Z", TZ: "America/New_York" }).status, 0);
  assert.deepEqual(fs.readdirSync(ctx.load).sort(), ["2026-12.csv", "2027-01.csv"]);
  assert.equal(ctx.lines().length, 3);
  assert.match(ctx.lines(path.join(ctx.load, "2027-01.csv"))[1], /^2027-01-01T00:30:00Z,/);
});

// `ps -axww -o command` as seen on the machine, paths shortened. [command, column or null]
const PROCESSES = [
  ["COMMAND", null],
  ["/Users/me/Library/Caches/ms-playwright/chromium_headless_shell-1200/chrome-headless-shell --headless --no-sandbox", "browsers"],
  ["/Users/me/Library/Caches/ms-playwright/chromium_headless_shell-1200/chrome-headless-shell --type=gpu-process --headless", null],
  ["/Users/me/Library/Caches/ms-playwright/chromium_headless_shell-1200/chrome-headless-shell --type=utility --headless", null],
  ["/Users/me/Library/Caches/ms-playwright/chromium_headless_shell-1200/chrome-headless-shell --type=renderer --headless", null],
  ["/bin/bash /Users/me/Library/Caches/ms-playwright/webkit-2200/pw_run.sh --inspector-pipe --headless", "browsers"],
  ["node /repo/node_modules/.bin/playwright test --workers=2 e2e/login.spec.js", "playwright"],
  ["/opt/homebrew/bin/node /repo/node_modules/playwright/lib/worker/workerProcessEntry.js", null],
  ["/opt/homebrew/bin/node /repo/node_modules/playwright/lib/worker/workerProcessEntry.js", null],
  ["node /repo/node_modules/.bin/vitest run", "unitTests"],
  ["/opt/homebrew/bin/node --test test/x.test.mjs", "unitTests"],
  ["node test/run-all.js", "unitTests"],
  ["node --test-reporter=spec test/x.test.mjs", "unitTests"],
  ["node --test-name-pattern x other.mjs", null],
  ["npm test", null],
  ["sh -c cd /repo && npm test", null],
  ["node src/server.js", null],
  ["node src/client.js --token=sk-secret-123", null],
];

// protects: AC3: each process shape counts in its one column or in none: browser main processes without their --type= children, the Playwright main process without its workers, node processes that run tests by flag, runner name or test folder, and neither npm nor sh wrappers; the CSV line holds the time and numbers only
// fails_when: a helper, worker or wrapper counts, a test process is missed or counts twice, or command text reaches the log
// no_claim: that the fixture is today's live process table; a tool that changes its process name is not caught here
test("countProcesses counts test processes by shape and the line carries no command text", () => {
  const counts = countProcesses(PROCESSES.map(([command]) => command));
  assert.deepEqual(counts, { browsers: 2, playwright: 1, unitTests: 4 });
  for (const [command, column] of PROCESSES) {
    assert.deepEqual(countProcesses([command]), { browsers: 0, playwright: 0, unitTests: 0, ...(column ? { [column]: 1 } : {}) }, command);
  }
  const line = csvLine({ time: NOW, load1: "1.00", load5: "2.00", load15: "3.00", swapMB: 497, freeMB: 5031, ...counts, build: 1, review: 0, qa: 0, coord: 2 });
  assert.equal(line, `${NOW},1.00,2.00,3.00,497,5031,2,1,4,1,0,0,2`);
});

// protects: the unitTests regexes match whole words and path segments, and any node binary name
// fails_when: latest/, contest/ or jest-worker/ count as tests, node24 or --test=… do not, or a non-node process with a test path counts
// no_claim: a suite started as `node some-script.js` outside a test folder (the spec's accepted gap)
test("countProcesses does not take look-alikes for unit tests", () => {
  const unit = (command) => countProcesses([command]).unitTests;
  for (const yes of ["/opt/homebrew/opt/node@24/bin/node24 --test", "node --test=x", "node a/tests/b.js", "node a/__tests__/b.js", "node /r/vitest/dist/workers/forks.js", "node /r/.bin/jest", "node /r/.bin/mocha lib"]) assert.equal(unit(yes), 1, yes);
  for (const no of ["node latest/a.js", "node contest/a.js", "node /r/jest-worker/build/child.js", "nodemon test/a.js", "vim test/a.js", "node --test-only a.js", ""]) assert.equal(unit(no), 0, no);
});

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    40922.
Pages active:                                 259001.
Pages inactive:                               261063.
Pages speculative:                             20031.
Pages throttled:                                   0.
Pages wired down:                             150000.
Pages purgeable:                                5000.
`;

// protects: AC4: swap is the floored `used` number, with a decimal point or a locale's comma; free is (free + inactive + speculative) pages × the printed page size, floored; text without the page size or the used number is an error, not a 0
// fails_when: a value is rounded up, purgeable pages are added, the page size is assumed, or unknown text yields a number
// no_claim: that free matches what Activity Monitor calls available
test("parseSwap and parseVmStat read the tools' text", () => {
  assert.equal(parseSwap("total = 2048.00M  used = 497.69M  free = 1550.31M  (encrypted)\n"), 497);
  assert.equal(parseSwap("total = 3072,00M  used = 1720,25M  free = 1351,75M  (encrypted)\n"), 1720);
  assert.equal(parseVmStat(VM_STAT), 5031);
  assert.throws(() => parseVmStat(VM_STAT.split("\n").slice(1).join("\n")), /no page size/);
  assert.throws(() => parseVmStat(VM_STAT.replace("Pages inactive", "Pages other")), /no "Pages inactive"/);
  assert.throws(() => parseSwap("unknown oid"), /used/);
});

// protects: AC4: a reading that fails leaves only its own cells empty, says which and what to do in two stderr lines, and the line is written with exit 0
// fails_when: the sample is lost, the exit code is not 0, a 0 stands in for an unknown value, or the failure is silent
// no_claim: on Linux the swap and free cells are empty in every case, so "only its own cells" is checked on macOS
test("a failed reading leaves its cell empty and the sample is still written", (t) => {
  const ctx = world(t);
  const cases = [
    ["load-swap", ["swapMB"], "load sample: swapMB unavailable: test fault at load-swap\nfix: this column is macOS-only (sysctl)\n"],
    ["load-free", ["freeMB"], "load sample: freeMB unavailable: test fault at load-free\nfix: this column is macOS-only (vm_stat)\n"],
    ["load-ps", ["browsers", "playwright", "unitTests"], "load sample: processes unavailable: test fault at load-ps\nfix: check /bin/ps\n"],
  ];
  for (const [index, [fault, empty, stderr]] of cases.entries()) {
    const result = ctx.run(["load", "sample"], { FLOW_TEST_FAIL: fault });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stderr.includes(stderr), result.stderr);
    assert.equal(ctx.lines().length, index + 3, "the line is written");
    const cells = ctx.last();
    for (const column of empty) assert.equal(cells[column], "", `${fault}: ${column}`);
    if (process.platform === "darwin") {
      assert.equal(result.stderr, stderr);
      assert.deepEqual(COLUMNS.filter((column) => cells[column] === ""), empty);
    }
  }
});

// Runs sample() in this process with a stand-in for execFileSync; returns stderr.
function sampleWith(t, ctx, run) {
  for (const key of ["FLOW_STATE", "FLOW_NOW"]) {
    process.env[key] = ctx.env[key];
    t.after(() => delete process.env[key]);
  }
  const written = [];
  const mock = t.mock.method(process.stderr, "write", (text) => written.push(text));
  try {
    sample({ run });
  } finally {
    mock.mock.restore();
  }
  return written.join("");
}

// protects: AC4: every tool is called by absolute path with an argument array and a 10 s limit (ps with room for 16 MiB); their text lands in its columns; a tool that times out gives an empty cell and a named reason
// fails_when: a hung tool can hold up the sampler, a tool depends on launchd's PATH, a value lands in another column, or a timeout loses the sample
// no_claim: that the real tools print this text (the live sample shows that)
test("sample runs each tool with a limit, and a timeout is a failed reading", (t) => {
  const ctx = world(t);
  const calls = [];
  const text = { "/bin/ps": PROCESSES.map(([command]) => command).join("\n"), "/usr/sbin/sysctl": "used = 497.69M", "/usr/bin/vm_stat": VM_STAT };
  const stderr = sampleWith(t, ctx, (bin, args, options) => {
    calls.push([bin, args]);
    assert.equal(options.timeout, 10_000);
    if (bin === "/bin/ps") assert.equal(options.maxBuffer, 16 * 1024 * 1024);
    return text[bin];
  });
  assert.equal(stderr, "");
  assert.deepEqual(calls, [["/usr/sbin/sysctl", ["-n", "vm.swapusage"]], ["/usr/bin/vm_stat", []], ["/bin/ps", ["-axww", "-o", "command"]]]);
  const cells = ctx.last();
  for (const column of ["load1", "load5", "load15"]) assert.match(cells[column], /^\d+\.\d\d$/);
  assert.equal(ctx.lines().at(-2).split(",").slice(4).join(","), "497,5031,2,1,4,0,0,0,0");

  const late = sampleWith(t, ctx, (bin) => {
    if (bin !== "/usr/bin/vm_stat") return text[bin];
    throw Object.assign(new Error("spawnSync /usr/bin/vm_stat ETIMEDOUT"), { code: "ETIMEDOUT" });
  });
  assert.equal(late, "load sample: freeMB unavailable: spawnSync /usr/bin/vm_stat ETIMEDOUT\nfix: this column is macOS-only (vm_stat)\n");
  assert.equal(ctx.last().freeMB, "");
  assert.equal(ctx.last().swapMB, "497");
});

// protects: AC5: the session columns count the state dir's records with status running, by role (initiative, project and hygiene as coord); done and archived records and unknown roles count nowhere
// fails_when: a finished or archived session counts, or a role lands in another column
// no_claim: that a running record's session is testing, or alive
test("the session columns count running records by role", (t) => {
  const running = (role) => ({ role, status: "running" });
  assert.deepEqual(sessionCounts([running("hygiene"), running("qa"), running("someday")]), { build: 0, review: 0, qa: 1, coord: 1 });

  const ctx = world(t);
  const records = [running("build"), running("build"), running("review"), running("project"), running("initiative"), { role: "build", status: "done" }, { role: "qa", status: "archived" }];
  ctx.seed(Object.fromEntries(records.map((record, index) => [`sessions/s-${index}/record.json`, record])));
  fs.mkdirSync(path.join(ctx.state, "sessions", "no-record"));
  fs.writeFileSync(path.join(ctx.state, "sessions", ".DS_Store"), "");
  const result = ctx.run(["load", "sample"]);
  assert.equal(result.status, 0, result.stderr);
  const { build, review, qa, coord } = ctx.last();
  assert.deepEqual({ build, review, qa, coord }, { build: "2", review: "1", qa: "0", coord: "2" });
});

// protects: AC5: a missing state dir or an unreadable record gives four empty session cells, the two stderr lines and exit 0
// fails_when: the sample is lost, the counts read 0 (or one short) as if known, or the sampler creates the state dir
// no_claim: —
test("sessions that cannot be counted leave four empty cells", (t) => {
  const ctx = world(t);
  const empty = () => ["build", "review", "qa", "coord"].every((column) => ctx.last()[column] === "");
  const gone = path.join(ctx.root, "gone", "state");
  const missing = ctx.run(["load", "sample"], { FLOW_STATE: gone, FLOW_LOAD: ctx.load });
  assert.equal(missing.status, 0, missing.stderr);
  assert.ok(missing.stderr.endsWith(`load sample: sessions unavailable: no state dir at ${gone}\nfix: set FLOW_STATE or create ${gone}\n`), missing.stderr);
  assert.ok(empty());
  assert.ok(!fs.existsSync(path.dirname(gone)));

  ctx.seed({ "sessions/good/record.json": { role: "build", status: "running" }, "sessions/bad/record.json": "{half" });
  const broken = ctx.run(["load", "sample"]);
  assert.equal(broken.status, 0, broken.stderr);
  assert.ok(broken.stderr.includes(`load sample: sessions unavailable: ${ctx.state}/sessions/bad/record.json is not valid JSON\nfix: `), broken.stderr);
  assert.ok(empty());
});

// protects: AC5: a log that cannot be written (FLOW_LOAD is a regular file, or a dir without write permission) is exit 1 with two lines that name the path
// fails_when: a lost sample exits 0, or the message does not say which path
// no_claim: a disk that fills up between the header and the sample; root, which may write anywhere
test("flow load sample exits 1 when the log cannot be written", (t) => {
  const ctx = world(t);
  const file = path.join(ctx.root, "a-file");
  fs.writeFileSync(file, "mine\n");
  const closed = path.join(ctx.root, "closed");
  fs.mkdirSync(closed, { mode: 0o555 });
  for (const dir of process.getuid() === 0 ? [file] : [file, closed]) {
    const result = ctx.run(["load", "sample"], { FLOW_LOAD: dir });
    assertRefusal(result, { first: /^load sample: cannot write / });
    const lines = result.stderr.trimEnd().split("\n");
    assert.equal(lines.length, 2, result.stderr);
    for (const line of lines) assert.ok(line.includes(dir), line);
  }
  assert.equal(fs.readFileSync(file, "utf8"), "mine\n");
});

// --- rule 4: the LaunchAgent -------------------------------------------------------------

// A copy of the CLI at <root>/<relative>, so plist and install can be tested from a main
// checkout and from a session worktree wherever this repo sits. HOME is a temp dir.
function checkout(ctx, relative) {
  const dir = path.join(ctx.root, relative);
  for (const sub of ["bin", "lib", "templates"]) fs.cpSync(path.join(ROOT, sub), path.join(dir, sub), { recursive: true });
  const home = path.join(ctx.root, "home");
  fs.mkdirSync(home, { recursive: true });
  return {
    dir,
    home,
    run(word, extraEnv = {}) {
      const env = { ...ctx.env, HOME: home, ...extraEnv };
      for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
      const result = spawnSync(process.execPath, [path.join(dir, "bin", "flow.mjs"), "load", word], { env, encoding: "utf8", timeout: 120_000 });
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  };
}

const stringsOf = (plist) => [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((match) => match[1]);

// protects: AC9: flow load plist renders label, absolute node, `<repo>/bin/flow.mjs load sample` without a shell, 60 s, RunAtLoad, the log under HOME, and FLOW_STATE and FLOW_LOAD when set; no placeholder and no ~ is left
// fails_when: launchd would get a bare command name, a shell, another interval, a ~ it does not expand, or a sampler that writes to another place than this shell's flow
// no_claim: that launchd starts it (the owner's install shows that)
test("flow load plist renders absolute paths and the environment", (t) => {
  const ctx = world(t);
  const main = checkout(ctx, "main-checkout");
  const load = path.join(ctx.root, "a & b");
  const result = main.run("plist", { FLOW_LOAD: load });
  assert.equal(result.status, 0, result.stderr);
  const plist = result.stdout;
  assert.doesNotMatch(plist, /~|\{\{|—/);
  const strings = stringsOf(plist);
  assert.equal(strings[0], "com.product-dev-flow.load");
  assert.ok(path.isAbsolute(strings[1]) && fs.existsSync(strings[1]), `node: ${strings[1]}`);
  const log = `${main.home}/Library/Logs/flow-load.log`;
  assert.deepEqual(strings.slice(2), [`${main.dir}/bin/flow.mjs`, "load", "sample", ctx.state, load.replace("&", "&amp;"), "Background", log, log]);
  assert.match(plist, /<key>EnvironmentVariables<\/key>\s*<dict>\s*<key>FLOW_STATE<\/key><string>[^<]*<\/string>\s*<key>FLOW_LOAD<\/key>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>StartInterval<\/key><integer>60<\/integer>/);
  const lint = spawnSync("plutil", ["-lint", "-"], { input: plist, encoding: "utf8" });
  if (lint.error?.code !== "ENOENT") assert.equal(lint.status, 0, lint.stdout + lint.stderr);
});

// protects: AC9: without FLOW_STATE and FLOW_LOAD the plist has no environment dict and is still valid
// fails_when: an empty dict, a placeholder dash or an invalid plist is rendered for the normal install
// no_claim: —
test("flow load plist has no environment when nothing is set", (t) => {
  const ctx = world(t);
  const main = checkout(ctx, "main-checkout");
  // Outside the test context, as the owner runs it: there flow needs no FLOW_STATE.
  const result = main.run("plist", { FLOW_STATE: undefined, NODE_TEST_CONTEXT: undefined });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /EnvironmentVariables|—|~|\{\{/);
  const lint = spawnSync("plutil", ["-lint", "-"], { input: result.stdout, encoding: "utf8" });
  if (lint.error?.code !== "ENOENT") assert.equal(lint.status, 0, lint.stdout + lint.stderr);
});

// protects: AC9: with no node on PATH, plist and install use the running node and say so in one stderr line
// fails_when: the plist gets an empty or bare node, or the owner is not told that an upgrade may delete that path
// no_claim: —
test("flow load plist and install fall back to the running node with a warning", (t) => {
  const ctx = world(t);
  const main = checkout(ctx, "main-checkout");
  for (const word of ["plist", "install"]) {
    const result = main.run(word, { PATH: "" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, `node is not on PATH; the plist uses ${process.execPath}, which a node upgrade may delete\n`);
    if (word === "plist") assert.equal(stringsOf(result.stdout)[1], process.execPath);
    else assert.ok(result.stdout.includes(`'${process.execPath}' '${main.dir}/bin/flow.mjs' load plist > `), result.stdout);
  }
});

// protects: AC9: plist and install refuse a relative FLOW_STATE or FLOW_LOAD, and refuse to run from a session worktree with a fix that names the main checkout and the same command
// fails_when: a plist or install lines that break later are printed, or the fix names the worktree
// no_claim: other checkouts that might be removed later
test("flow load plist and install refuse relative paths and a session worktree", (t) => {
  const ctx = world(t);
  const main = checkout(ctx, "main-checkout");
  const lane = checkout(ctx, path.join("main-checkout", ".claude", "worktrees", "pro-70-build"));
  for (const word of ["plist", "install"]) {
    for (const [key, value] of [["FLOW_LOAD", "logs/load"], ["FLOW_LOAD", "~/load"], ["FLOW_STATE", "state"]]) {
      const relative = main.run(word, { [key]: value });
      assertRefusal(relative, { first: new RegExp(`^flow load: ${key} is ".*", a relative path`), fix: /^fix: export an absolute path$/ });
      assert.equal(relative.stdout, "");
    }
    const result = lane.run(word);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "", "printed nothing to paste");
    assert.equal(
      result.stderr,
      `flow load: ${lane.dir} is a session worktree; a LaunchAgent rendered from it breaks when the worktree is removed\n` +
        `fix: node '${main.dir}/bin/flow.mjs' load ${word}   (from the main checkout ${main.dir})\n`,
    );
  }
});

// protects: AC10: flow load install prints the load dir and the re-install note, then render, enable, bootstrap, the checks and the turn-off lines in that order, every path absolute; it installs nothing
// fails_when: a line is missing, out of order or holds a ~, a comment line sits in the paste block, or anything is written to HOME or the load dir
// no_claim: that launchctl accepts the lines (the owner runs them)
test("flow load install prints the owner's lines and installs nothing", (t) => {
  const ctx = world(t);
  const main = checkout(ctx, "main-checkout");
  const result = main.run("install");
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /~/);
  assert.doesNotMatch(result.stdout, /^\s*#/m);
  const job = `gui/${process.getuid()}/com.product-dev-flow.load`;
  const target = `'${main.home}/Library/LaunchAgents/com.product-dev-flow.load.plist'`;
  const lines = result.stdout.split("\n");
  const render = lines.find((line) => line.endsWith(` '${main.dir}/bin/flow.mjs' load plist > ${target}`));
  assert.ok(render && path.isAbsolute(render.slice(1)), result.stdout);
  // Without the headings (they end with a colon) and the empty lines between the blocks.
  assert.deepEqual(lines.filter((line) => line !== "" && !line.endsWith(":")), [
    "Nothing was installed; run these yourself.",
    `load dir: ${ctx.load}`,
    "Already installed? Run the turn-off lines below first.",
    render,
    `launchctl enable ${job}`,
    `launchctl bootstrap gui/${process.getuid()} ${target}`,
    `launchctl print ${job}`,
    `tail -n 3 '${ctx.load}/2026-12.csv'`,
    `tail -n 20 '${main.home}/Library/Logs/flow-load.log'`,
    `launchctl bootout ${job}`,
    `launchctl disable ${job}`,
  ]);
  assert.deepEqual(fs.readdirSync(main.home), []);
  assert.ok(!fs.existsSync(ctx.load));
});

// --- rule 3: the summary ---------------------------------------------------------------------

const CORES = os.cpus().length; // the summary reads it the same way

// A sample line with quiet values; `cells` replaces some of them.
function line(time, cells = {}) {
  return csvLine({ time, load1: "1.00", load5: "1.00", load15: "1.00", swapMB: 100, freeMB: 2000, browsers: 0, playwright: 0, unitTests: 0, build: 0, review: 0, qa: 0, coord: 1, ...cells });
}

// Writes month files: { "2026-12.csv": [line, …] }, each under our header.
function writeMonths(ctx, files) {
  fs.mkdirSync(ctx.load, { recursive: true });
  for (const [name, lines] of Object.entries(files)) fs.writeFileSync(path.join(ctx.load, name), [HEADER, ...lines, ""].join("\n"));
}

function summaryOf(ctx, args, env = {}) {
  const result = ctx.run(["load", ...args], { TZ: "UTC", ...env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout.trimEnd().split("\n");
}

// One day, 2026-12-16 00:00 to 23:59 UTC, 1440 samples one minute apart. Every sample
// has a rank 0 to 1439 and its values follow from it, so a quantile names its rank: with
// 1440 samples the median is rank 720 and p90 is rank 1296 (floor(0.9 * 1440)).
// The 720 samples of 08:00 to 19:59 hold the ranks 720 to 1439, in scrambled order.
function dayFixture() {
  return Array.from({ length: 1440 }, (_, index) => {
    const daytime = index >= 480 && index < 1200;
    // 7 shares no factor with 720, so each daytime rank comes up once.
    const rank = daytime ? 720 + (((index - 480) * 7) % 720) : index < 480 ? index : index - 720;
    // load1: rank / 500, then a jump for the 115 highest. Rank 1324 sits exactly on the core
    // count (not above it), and the two highest share one value.
    let load1 = rank / 500;
    if (rank === 1324) load1 = CORES;
    if (rank > 1324) load1 = 100 + Math.min(rank, 1438);
    const time = new Date(Date.UTC(2026, 11, 16, 0, index)).toISOString().replace(".000", "");
    return {
      time,
      rank,
      cells: {
        load1: load1.toFixed(2),
        load5: ((1439 - rank) / 50).toFixed(2),
        swapMB: 1000 + rank,
        freeMB: 5000 - rank,
        browsers: rank % 10,
        playwright: rank % 3,
        unitTests: rank > 1000 ? 11 : 0,
        build: rank % 5,
        review: rank % 2,
        coord: 6,
      },
    };
  });
}

// protects: AC6: the whole printed block for a day of known values: skipped lines counted with the first one's place, daytime is local hours 08 to 19, the old quantile rule, the share strictly above the core count, the note on empty cells, and the five highest load1 with equal ones in time order and a dash for an empty cell
// fails_when: any line, number, label or order of the block changes, or a bad line or an empty cell is counted as a value
// no_claim: a machine with fewer than 3 cores (the fixture's ranks assume more); that these measures are the useful ones
test("flow load prints the fixed block for a day", (t) => {
  const ctx = world(t);
  const lines = dayFixture().map(({ time, rank, cells }) => line(time, rank === 1437 ? { ...cells, swapMB: "" } : cells));
  lines.splice(750, 0, "2026-12-16T12:30:00Z,1.00,1.00,1.00,5"); // file line 752: the header is line 1
  writeMonths(ctx, { "2026-12.csv": lines });
  assert.deepEqual(summaryOf(ctx, ["2026-12-16"], { HOME: "/home/me" }), [
    `load log: 1440 samples, 2026-12-16 00:00 to 2026-12-16 23:59 local, ${CORES} cores (files: 2026-12.csv)`,
    "1 lines skipped (first: 2026-12.csv:752)",
    "load1 median / p90 / peak, whole period:   1.44 / 2.59 / 1538.00",
    "load1 median / p90 / peak, 08:00-20:00:    2.16 / 1468.00 / 1538.00 (720 samples)",
    `${`samples with load1 above ${CORES} cores:`.padEnd(43)}8% (115)`,
    "load5 median / p90 / peak:                 14.40 / 25.92 / 28.78",
    "swap MB median / peak:                     1719 / 2439", // 1439 values: rank 1437 is empty
    "free MB median / low:                      4281 / 3561",
    "headless browsers median / peak:           5 / 9",
    "playwright runners median / peak:          1 / 2",
    "unit test processes median / peak:         0 / 11",
    "(1 samples without swapMB; see /home/me/Library/Logs/flow-load.log)",
    "peaks (5 highest load1):",
    "  2026-12-16 16:34  load1 1538.00  swap 2438 MB  browsers 8  playwright 1  unitTests 11  sessions build 3 / review 0 / qa 0 / coord 6",
    "  2026-12-16 18:17  load1 1538.00  swap 2439 MB  browsers 9  playwright 2  unitTests 11  sessions build 4 / review 1 / qa 0 / coord 6",
    "  2026-12-16 14:51  load1 1537.00  swap — MB  browsers 7  playwright 0  unitTests 11  sessions build 2 / review 1 / qa 0 / coord 6",
    "  2026-12-16 13:08  load1 1536.00  swap 2436 MB  browsers 6  playwright 2  unitTests 11  sessions build 1 / review 0 / qa 0 / coord 6",
    "  2026-12-16 11:25  load1 1535.00  swap 2435 MB  browsers 5  playwright 1  unitTests 11  sessions build 0 / review 1 / qa 0 / coord 6",
  ]);
});

// protects: PRO-75: a day whose samples change from five minutes to one minute apart (the reinstall) still summarizes: every sample counts once, whatever time lies between two
// fails_when: lines of the old interval are dropped, or samples are weighted by the minutes they stand for
// no_claim: that such a day's median compares with one of a single interval (the minutes after the change weigh more)
test("flow load summarizes a day with both sampling intervals", (t) => {
  const ctx = world(t);
  const at = (minute, load1) => line(new Date(Date.UTC(2026, 11, 16, 10, minute)).toISOString().replace(".000", ""), { load1 });
  const old = [0, 5, 10, 15].map((minute) => at(minute, "1.00"));
  const recent = [16, 17, 18, 19, 20].map((minute) => at(minute, "2.00"));
  writeMonths(ctx, { "2026-12.csv": [...old, ...recent] });
  const lines = summaryOf(ctx, ["2026-12-16"]);
  assert.equal(lines[0], `load log: 9 samples, 2026-12-16 10:00 to 2026-12-16 10:20 local, ${CORES} cores (files: 2026-12.csv)`);
  // By samples the median is 2.00 (5 of 9); weighted by minutes it would be 1.00.
  assert.equal(lines[1], "load1 median / p90 / peak, whole period:   2.00 / 2.00 / 2.00");
  assert.equal(lines[2], "load1 median / p90 / peak, 08:00-20:00:    2.00 / 2.00 / 2.00 (9 samples)");
});

// protects: AC6: without bad lines and empty cells the block has neither the skipped line nor a "samples without" line; a last line without its newline is skipped and counted even when it has all its fields
// fails_when: a note appears with nothing to note, or a number whose last digits may be missing is taken as a value
// no_claim: that the sampler never writes such a line (prepareFile ends it before the next sample)
test("flow load notes skipped lines and empty cells only when there are some", (t) => {
  const ctx = world(t);
  const lines = [line("2026-12-16T08:00:00Z"), line("2026-12-16T08:05:00Z")];
  writeMonths(ctx, { "2026-12.csv": lines });
  const clean = summaryOf(ctx, ["today"]);
  assert.equal(clean.length, 13); // the first line, 9 measures, the peaks title, 2 peaks
  assert.ok(!clean.some((text) => /skipped|samples without/.test(text)), clean.join("\n"));
  for (const partial of ["2026-12-16T08:1", line("2026-12-16T08:10:00Z", { load1: "99.00" })]) {
    writeMonths(ctx, { "2026-12.csv": lines });
    fs.appendFileSync(ctx.month, partial);
    const [first, second, ...rest] = summaryOf(ctx, ["today"]);
    assert.match(first, /^load log: 2 samples, /);
    assert.equal(second, "1 lines skipped (first: 2026-12.csv:4)");
    assert.deepEqual(rest, clean.slice(1));
  }
});

// protects: AC6: which lines are samples: another number of fields, a time Date.parse rejects and a cell that is no number are skipped with their line numbers; an empty cell is kept as null; a file that is empty or has only a header has neither
// fails_when: a broken line reaches the numbers, or a good one is dropped
// no_claim: a wrong number that is still a number
test("parseLog separates samples from lines that do not parse", () => {
  const good = line("2026-12-16T08:00:00Z", { swapMB: "" });
  const { samples, skipped } = parseLog([HEADER, good, "", `${good},1`, line("noon"), line("2026-12-16T08:05:00Z", { load1: "high" }), line("2026-12-16T08:05:00Z", { qa: " " }), HEADER, good, ""].join("\n"));
  assert.equal(samples.length, 2);
  assert.equal(samples[0].time, Date.UTC(2026, 11, 16, 8));
  assert.equal(samples[0].swapMB, null);
  assert.equal(samples[0].load1, 1);
  assert.deepEqual(skipped, [3, 4, 5, 6, 7, 8]);
  for (const text of ["", HEADER, `${HEADER}\n`]) assert.deepEqual(parseLog(text), { samples: [], skipped: [] });
});

// protects: AC6: the quantile rule of the earlier summary, sorted[min(n - 1, floor(p * n))]
// fails_when: another rule (nearest rank, interpolation) replaces it and the numbers stop comparing with the old ones
// no_claim: that it is the best estimate for few samples
test("quantile keeps the old summary's rule", () => {
  const ten = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  assert.equal(quantile(ten, 0.5), 5);
  assert.equal(quantile(ten, 0.9), 9);
  assert.equal(quantile([7], 0.9), 7);
  assert.equal(quantile([], 0.5), undefined);
});

// protects: AC7: each form of a period selects its local days (FLOW_NOW is the now), <n>d the last n * 24 hours ending now, and a period of 3 samples has 3 peaks rows
// fails_when: a form is refused, a boundary sample falls on the wrong side, today is not the default, or n days are calendar days
// no_claim: samples in the future of FLOW_NOW, beyond that today runs to the end of the day
test("flow load selects the samples of a period", (t) => {
  const ctx = world(t);
  const times = [
    "2026-11-30T23:59:59Z", "2026-12-01T00:00:00Z", "2026-12-09T23:59:59Z", "2026-12-10T00:00:00Z", "2026-12-11T12:00:00Z", "2026-12-12T23:59:59Z", "2026-12-13T00:00:00Z",
    "2026-12-13T08:18:59Z", "2026-12-13T08:19:00Z", "2026-12-15T00:00:00Z", "2026-12-15T23:59:59Z", "2026-12-16T00:00:00Z", NOW, "2026-12-16T23:59:59Z", "2026-12-31T23:59:59Z",
  ];
  const inMonth = (month) => times.filter((time) => time.startsWith(month)).map((time) => line(time));
  writeMonths(ctx, { "2026-11.csv": inMonth("2026-11"), "2026-12.csv": inMonth("2026-12"), "2027-01.csv": [line("2027-01-01T00:00:00Z")] });
  for (const [args, count, first, last] of [
    [[], 3, "2026-12-16 00:00", "2026-12-16 23:59"],
    [["today"], 3, "2026-12-16 00:00", "2026-12-16 23:59"],
    [["yesterday"], 2, "2026-12-15 00:00", "2026-12-15 23:59"],
    [["3d"], 5, "2026-12-13 08:19", "2026-12-16 08:19"],
    [["2026-12"], 14, "2026-12-01 00:00", "2026-12-31 23:59"],
    [["2026-12-10..2026-12-12"], 3, "2026-12-10 00:00", "2026-12-12 23:59"],
  ]) {
    const lines = summaryOf(ctx, args);
    assert.equal(lines[0], `load log: ${count} samples, ${first} to ${last} local, ${CORES} cores (files: 2026-12.csv)`, args.join());
    assert.equal(lines.filter((text) => /^ {2}\d{4}-/.test(text)).length, Math.min(count, 5), args.join());
  }
  assert.match(summaryOf(ctx, ["99999999999d"])[0], /^load log: 13 samples, .* \(files: 2026-11\.csv, 2026-12\.csv\)$/);
});

// protects: AC7: local days against UTC month files: the Berlin day that starts in the old UTC month reads and names both files, one that ends before UTC midnight reads one; yesterday across the change to summer time holds 23 hours
// fails_when: files are chosen by the local month, days are cut in UTC, or a day is taken as 24 hours
// no_claim: time zones whose clocks change at midnight
test("flow load cuts days in local time and finds them in UTC months", (t) => {
  const ctx = world(t);
  writeMonths(ctx, {
    "2026-03.csv": ["2026-03-28T22:59:59Z", "2026-03-28T23:00:00Z", "2026-03-29T21:59:59Z", "2026-03-29T22:00:00Z"].map((time) => line(time)),
    "2026-12.csv": ["2026-12-30T23:00:00Z", "2026-12-31T22:59:59Z", "2026-12-31T23:00:00Z"].map((time) => line(time)),
    "2027-01.csv": ["2027-01-01T22:59:59Z", "2027-01-01T23:00:00Z"].map((time) => line(time)),
  });
  const berlin = (args, env = {}) => summaryOf(ctx, args, { TZ: "Europe/Berlin", ...env })[0];
  assert.equal(berlin(["2027-01-01"]), `load log: 2 samples, 2027-01-01 00:00 to 2027-01-01 23:59 local, ${CORES} cores (files: 2026-12.csv, 2027-01.csv)`);
  assert.equal(berlin(["2026-12-31"]), `load log: 2 samples, 2026-12-31 00:00 to 2026-12-31 23:59 local, ${CORES} cores (files: 2026-12.csv)`);
  assert.equal(berlin(["yesterday"], { FLOW_NOW: "2026-03-30T10:00:00Z" }), `load log: 2 samples, 2026-03-29 00:00 to 2026-03-29 23:59 local, ${CORES} cores (files: 2026-03.csv)`);

  const zone = process.env.TZ;
  t.after(() => (zone === undefined ? delete process.env.TZ : (process.env.TZ = zone)));
  process.env.TZ = "Europe/Berlin";
  const { from, to } = parsePeriod("yesterday", Date.parse("2026-03-30T10:00:00Z"));
  assert.equal(to + 1 - from, 23 * 60 * 60 * 1000);
});

// protects: AC7: columns are found by the header's names: an unknown one is ignored, a missing one shows a dash in the measures and the peaks and no "samples without" line
// fails_when: cells are read by position, or a missing column stops the summary or counts as empty cells
// no_claim: a file without load1 or time
test("flow load reads a file by its own header", (t) => {
  const ctx = world(t);
  fs.mkdirSync(ctx.load);
  fs.writeFileSync(ctx.month, "time,cores,load1,load5,load15,browsers,playwright,unitTests,build,review,qa,coord\n2026-12-16T08:00:00Z,many,2.50,3.00,4.00,5,6,7,1,2,3,4\n");
  const lines = summaryOf(ctx, []);
  assert.ok(lines.includes("swap MB median / peak:                     — / —"), lines.join("\n"));
  assert.ok(lines.includes("free MB median / low:                      — / —"), lines.join("\n"));
  assert.ok(lines.includes("headless browsers median / peak:           5 / 5"), lines.join("\n"));
  assert.equal(lines.at(-1), "  2026-12-16 08:00  load1 2.50  swap — MB  browsers 5  playwright 6  unitTests 7  sessions build 1 / review 2 / qa 3 / coord 4");
  assert.ok(!lines.some((text) => /skipped|samples without/.test(text)), lines.join("\n"));
});

// protects: AC7: a word that is neither a period nor a command, or a date no calendar has, is refused with the list of both; an extra argument is refused too
// fails_when: one of them exits 0, samples, summarizes another day than the one typed, or leaves the owner without the valid words
// no_claim: which words the owner may mistype
test("flow load refuses what is neither a period nor a command", (t) => {
  const ctx = world(t);
  writeMonths(ctx, { "2026-12.csv": [line(NOW)] });
  for (const word of ["2026-13", "2026-02-30", "tomorrow", "0d", "xd", "2026-12-12..2026-12-10", "instal", "constructor", ""]) {
    const result = ctx.run(["load", word], { TZ: "UTC" });
    assertRefusal(result, { first: new RegExp(`^flow load: "${word.replaceAll(".", "\\.")}" is neither a period nor a command$`), fix: WORDS });
    assert.equal(result.stdout, "");
  }
  for (const word of ["sample", "today"]) {
    assertRefusal(ctx.run(["load", word, "now"]), { first: /^flow load: unexpected argument "now"$/, fix: /^fix: usage: flow load \[<period>\] \| flow load sample \| flow load plist \| flow load install$/ });
  }
  assert.equal(ctx.lines().length, 3);
});

// protects: AC8: a period without samples exits 1 and names the period and where it looked; the fix fits the reason: no month file (a moved-aside one does not count), files without a sample, a newest sample older than 3 minutes, or samples on other days
// fails_when: it exits 0 with an empty block, a .old file is read, or the fix sends the owner to the wrong place
// no_claim: that a stopped sampler is the reason (launchctl print tells)
test("flow load without samples says where it looked and what to do", (t) => {
  const ctx = world(t);
  const refused = (period, looked, fix) => {
    const result = ctx.run(["load", ...period], { TZ: "UTC" });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `flow load: no samples for ${period[0] ?? "today"} in ${looked}\nfix: ${fix}\n`);
  };
  refused([], `${ctx.load} (no 2026-12.csv)`, "flow load install");
  fs.mkdirSync(ctx.load);
  fs.writeFileSync(`${ctx.month}.old`, `${HEADER}\n${line(NOW)}\n`);
  refused(["today"], `${ctx.load} (no 2026-12.csv)`, "flow load install");
  refused(["2026-11-01..2026-12-16"], `${ctx.load} (no file from 2026-11.csv to 2026-12.csv)`, "flow load install");

  writeMonths(ctx, { "2026-11.csv": [], "2026-12.csv": [] });
  refused(["today"], ctx.month, "the load dir has files but no sample line yet: 2026-11.csv, 2026-12.csv");

  // 3 minutes old exactly is fresh, one second more is not.
  writeMonths(ctx, { "2026-11.csv": [line("2026-11-30T10:00:00Z")], "2026-12.csv": [line("2026-12-16T08:16:00Z")] });
  refused(["2026-12-10"], ctx.month, "flow load 2026-11-30..2026-12-16");
  writeMonths(ctx, { "2026-12.csv": [line("2026-12-16T08:15:59Z")] });
  refused(["2026-12-10"], ctx.month, `launchctl print gui/${process.getuid()}/com.product-dev-flow.load (last sample 2026-12-16 08:15 local)`);
});

// protects: AC8: a month file that cannot be read stops the summary with exit 1, the file, the reason and the ls line
// fails_when: the file is skipped and the numbers look complete, or the error is a stack trace
// no_claim: a file without read permission when the suite runs as root (a directory in its place covers the path)
test("flow load stops at a month file it cannot read", (t) => {
  const ctx = world(t);
  writeMonths(ctx, { "2026-11.csv": [line("2026-11-30T10:00:00Z")] });
  fs.mkdirSync(ctx.month);
  const refused = (file, reason) => {
    const result = ctx.run(["load", "2026-11-30..2026-12-16"], { TZ: "UTC" });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `flow load: cannot read ${file}: ${reason}\nfix: ls -l ${file}\n`);
  };
  refused(ctx.month, "EISDIR: illegal operation on a directory");
  fs.rmdirSync(ctx.month);
  if (process.getuid() !== 0) {
    fs.writeFileSync(ctx.month, `${HEADER}\n`, { mode: 0o000 });
    refused(ctx.month, "EACCES: permission denied");
  }
  fs.rmSync(ctx.load, { recursive: true });
  fs.writeFileSync(ctx.load, "");
  refused(ctx.load, "ENOTDIR: not a directory");
});
