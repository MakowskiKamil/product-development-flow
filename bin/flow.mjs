#!/usr/bin/env node
// flow: starts Claude Code sessions as a hierarchy that mirrors Linear and keeps
// their records, cards, plans and notes in a local git store.
// Exit codes: 0 done, 1 refused or invalid, 2 claude failed. Messages go to stderr.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { refreshCards } from "../lib/cards.mjs";
import { FlowError, fail, formatError } from "../lib/fail.mjs";
import { COORDINATOR_ROLES, ISSUE_ROLES } from "../lib/ids.mjs";
import { finishUpdate, requestStatus, requestUpdate, setKeeperUpdate, statusLine, updateStatus } from "../lib/keeperUpdate.mjs";
import { install as loadInstall, plist as loadPlist, sample as loadSample, summary as loadSummary } from "../lib/load.mjs";
import { PHASES, addNote, movePhase, storePlan } from "../lib/plan.mjs";
import { checkInitPlaybook, scaffoldPlaybook } from "../lib/playbook.mjs";
import { USAGE as REPORT_USAGE, report } from "../lib/report.mjs";
import { spawn } from "../lib/spawn.mjs";
import { initState } from "../lib/state.mjs";
import { treeLines } from "../lib/tree.mjs";
import { archive, readArchiver, setArchiver, setFields } from "../lib/update.mjs";

// One line per command: its usage and the function that runs it.
const COMMANDS = {
  init: { usage: "flow init [--playbook <name>] | flow init --playbook <name> --repo <path> [--linear <url>] [--base <branch>]", run: init },
  spawn: { usage: "flow spawn initiative <I-id> --name <n> | project <P-id> --name <n> [--initiative <I-id>] | hygiene | <issue-id> <build|review|qa> --project <P-id|H> [--again]   (all: [--model <m>] [--effort <e>]; initiative, project, hygiene also [--playbook <pb>])", run: spawnCommand },
  plan: { usage: "flow plan <P-id|H> --file <path>", run: planCommand },
  phase: { usage: `flow phase <P-id> <${PHASES.join("|")}>`, run: phaseCommand },
  note: { usage: "flow note <P-id|I-id|H|issue-id> --text <t> [--project <P-id|H>]", run: noteCommand },
  refresh: { usage: "flow refresh <slug|P-id|H|all>", run: refreshCommand },
  tree: { usage: "flow tree [--all]", run: treeCommand },
  set: { usage: "flow set <slug> pr=<n> | branch=<b> | status=done", run: setCommand },
  archive: { usage: "flow archive <slug>", run: archiveCommand },
  archiver: { usage: "flow archiver [<name>]", run: archiverCommand },
  update: { usage: "flow update on | off | request <P-id> --commit <sha> --tag <tag> | status [<tag>] | finish <tag>", run: updateCommand },
  load: { usage: "flow load [<period>] | flow load sample | flow load plist | flow load install", run: loadCommand },
  report: { usage: REPORT_USAGE, run: reportCommand },
  dashboard: { usage: "flow dashboard [--port <n>] [--restart-on-update] | flow dashboard --hosted [--port <n>] | flow dashboard snapshot | flow dashboard push-config <url> | flow dashboard plist [--port <n>] | flow dashboard install [--port <n>]", run: dashboardCommand },
};

function commandList() {
  return Object.values(COMMANDS).map((command) => `  ${command.usage}`);
}

function parse(argv, options, usage) {
  try {
    return parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (error) {
    fail(error.message, `usage: ${usage}`);
  }
}

const INIT_OPTIONS = { playbook: { type: "string" }, repo: { type: "string" }, linear: { type: "string" }, base: { type: "string" } };

function init(argv) {
  const usage = COMMANDS.init.usage;
  const { values, positionals } = parse(argv, INIT_OPTIONS, usage);
  if (positionals.length) fail(`unexpected argument ${JSON.stringify(positionals[0])}`, `usage: ${usage}`);
  if (values.repo === undefined) {
    for (const option of ["linear", "base"]) if (values[option] !== undefined) fail(`--${option} needs --repo`, `usage: ${usage}`);
    if (values.playbook) checkInitPlaybook(values.playbook);
    const dir = initState({ playbook: values.playbook });
    console.log(`created state dir ${dir}`);
    return;
  }
  if (values.playbook === undefined) fail("--repo needs --playbook <name>", `usage: ${usage}`);
  const result = scaffoldPlaybook(values.playbook, { repo: values.repo, linear: values.linear, base: values.base });
  console.log(
    [
      `created playbook ${result.playbookDir}`,
      `created state dir ${result.stateDir}`,
      "next:",
      `  mkdir -p ~/.local/bin && ln -s ${fileURLToPath(import.meta.url)} ~/.local/bin/flow`,
      '  add "Bash(flow:*)" to permissions.allow in ~/.claude/settings.json (see README: Install)',
      '  flow spawn initiative I-1 --name "<an initiative name>" --model haiku',
      ...(result.placeholder ? [`linearWorkspaceUrl is a placeholder; edit ${path.join(result.playbookDir, "config.json")} before the first spawn`] : []),
    ].join("\n"),
  );
}

const SPAWN_OPTIONS = {
  name: { type: "string" },
  initiative: { type: "string" },
  project: { type: "string" },
  playbook: { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  again: { type: "boolean" },
};

// Which options each spawn form takes besides --model/--effort. Coordinators also take
// --playbook; issue sessions always use their project's playbook.
const SPAWN_FORMS = {
  initiative: { extra: ["name"], takesId: true },
  project: { extra: ["name", "initiative"], takesId: true },
  hygiene: { extra: [], takesId: false },
  issue: { extra: ["project", "again"], takesId: true },
};

function spawnCommand(argv) {
  const usage = COMMANDS.spawn.usage;
  const { values, positionals } = parse(argv, SPAWN_OPTIONS, usage);
  const [first, second, ...rest] = positionals;
  const kind = COORDINATOR_ROLES.includes(first) ? first : "issue";
  const form = SPAWN_FORMS[kind];
  const allowed = new Set([...form.extra, ...(kind === "issue" ? ["model", "effort"] : ["playbook", "model", "effort"])]);
  for (const option of Object.keys(values)) {
    if (!allowed.has(option)) fail(`--${option} is not an option of flow spawn ${kind === "issue" ? "<issue-id> <role>" : kind}`, `usage: ${usage}`);
  }

  const options = { kind, ...values };
  if (kind === "issue") {
    if (first === undefined) fail("no spawn target given", `usage: ${usage}`);
    if (!ISSUE_ROLES.includes(second)) fail(`role ${JSON.stringify(second ?? "")} for ${first} is not one of ${ISSUE_ROLES.join(", ")}`, `flow spawn ${first} build --project <P-id|H>`);
    if (values.project === undefined) fail(`${first} ${second} has no --project`, `flow spawn ${first} ${second} --project <P-id|H>`);
    if (rest.length) fail(`unexpected argument ${JSON.stringify(rest[0])}`, `usage: ${usage}`);
    Object.assign(options, { id: first, role: second });
  } else {
    const extra = form.takesId ? rest : [second, ...rest].filter((value) => value !== undefined);
    if (extra.length) fail(`unexpected argument ${JSON.stringify(extra[0])}`, `usage: ${usage}`);
    if (form.takesId) options.id = second;
  }

  const { record, cardFile } = spawn(options);
  console.log(`started "${record.name}"`);
  console.log(`  slug: ${record.slug}`);
  console.log(`  job: ${record.jobId} (session ${record.sessionId})`);
  console.log(`  card: ${cardFile}`);
}

function treeCommand(argv) {
  const { values, positionals } = parse(argv, { all: { type: "boolean" } }, COMMANDS.tree.usage);
  if (positionals.length) fail(`unexpected argument ${JSON.stringify(positionals[0])}`, `usage: ${COMMANDS.tree.usage}`);
  console.log(treeLines({ all: values.all }).join("\n"));
}

function setCommand(argv) {
  const { positionals } = parse(argv, {}, COMMANDS.set.usage);
  const [slug, ...pairs] = positionals;
  if (slug === undefined) fail("no slug given", `usage: ${COMMANDS.set.usage}`);
  const { record, changed } = setFields(slug, pairs);
  if (!changed.length) console.log(`${slug}: no change`);
  else console.log(`${slug}: ${changed.map((key) => `${key}=${record[key]}`).join(" ")}`);
}

function archiveCommand(argv) {
  const { positionals } = parse(argv, {}, COMMANDS.archive.usage);
  const [slug, ...rest] = positionals;
  if (slug === undefined) fail("no slug given", `usage: ${COMMANDS.archive.usage}`);
  if (rest.length) fail(`unexpected argument ${JSON.stringify(rest[0])}`, `usage: ${COMMANDS.archive.usage}`);
  const { record, wasArchived, openChildren, stop, unpin, archiver, brokenConfig } = archive(slug);
  console.log(`${wasArchived ? "already archived" : "archived"} "${record.name}" (${slug})`);
  console.log(stop.gone ? `  ${stop.message}` : `  stopped job ${stop.jobId}`);
  if (unpin.warning) process.stderr.write(`flow archive: warning: ${unpin.warning}\n`);
  else console.log(unpin.written ? "  unpinned" : "  was not pinned");
  if (openChildren.length) {
    console.log(`  open children, now ORPHAN until archived: ${openChildren.map((child) => `"${child.name}" (${child.slug})`).join(", ")}`);
  }
  if (brokenConfig) process.stderr.write(`flow archive: warning: ${brokenConfig} is not valid JSON; no archiver read\n`);
  console.log(`  ${handOffLine(record, archiver)}`);
}

// Always the last line of flow archive. The role briefs tell the calling session to send
// what follows `tell "<archiver>": ` to that session, so its form must not change alone.
function handOffLine(record, archiver) {
  const id = record.appSessionId;
  if (!id) return "no app session id found; archive the app entry by hand if it stays";
  if (!archiver) return `app session ${id} stays in the app until archived there; no archiver configured (flow archiver "<name>")`;
  return `tell "${archiver}": archive ${id} ("${record.name}", ${record.slug})`;
}

function archiverCommand(argv) {
  const usage = COMMANDS.archiver.usage;
  const { positionals } = parse(argv, {}, usage);
  const [name, ...rest] = positionals;
  if (rest.length) fail(`unexpected argument ${JSON.stringify(rest[0])}`, `usage: ${usage} (quote a name with spaces)`);
  if (name === undefined) console.log(readArchiver() ?? "no archiver configured");
  else console.log(`archiver: ${setArchiver(name)}`);
}

const LOAD_COMMANDS = {
  sample: loadSampleCommand,
  plist: () => process.stdout.write(loadPlist()),
  install: () => console.log(loadInstall()),
};

function loadCommand(argv) {
  const { positionals } = parse(argv, {}, COMMANDS.load.usage);
  const [word, ...rest] = positionals;
  if (rest.length) fail(`unexpected argument ${JSON.stringify(rest[0])}`, `usage: ${COMMANDS.load.usage}`);
  if (Object.hasOwn(LOAD_COMMANDS, word ?? "")) LOAD_COMMANDS[word]();
  else console.log(loadSummary(word)); // no word: today
}

// Prints its own failure: in the LaunchAgent's log a failed sample starts with
// "load sample:", like the lines of a failed reading.
function loadSampleCommand() {
  try {
    loadSample();
  } catch (error) {
    process.stderr.write(`${formatError("load sample", error)}\n`);
    process.exitCode = 1;
  }
}

function reportCommand(argv) {
  const { values, positionals } = parse(argv, { only: { type: "string" } }, REPORT_USAGE);
  const [period, ...rest] = positionals;
  if (rest.length) fail(`unexpected argument ${JSON.stringify(rest[0])}`, `usage: ${REPORT_USAGE}`);
  console.log(report(period, { only: values.only }));
}

const DASHBOARD_OPTIONS = { port: { type: "string" }, "restart-on-update": { type: "boolean" }, hosted: { type: "boolean" } };

// Print the LaunchAgent and the lines that install it (lib/dashboard/agent.mjs).
const DASHBOARD_AGENT_WORDS = ["plist", "install"];

function parsePort(text, name) {
  if (!/^\d{1,5}$/.test(text) || Number(text) > 65535) fail(`${name} ${JSON.stringify(text)} is not a port number`, "use a number up to 65535, e.g. --port 4681");
  return Number(text);
}

// WHY import() here: every other command starts without loading an HTTP server.
async function dashboardCommand(argv) {
  const usage = COMMANDS.dashboard.usage;
  const { values, positionals } = parse(argv, DASHBOARD_OPTIONS, usage);
  const [word, ...rest] = positionals;
  if (word === "push-config") return pushConfigCommand(rest, values, usage);
  if (word !== undefined && word !== "snapshot" && !DASHBOARD_AGENT_WORDS.includes(word)) fail(`unexpected argument ${JSON.stringify(word)}`, `usage: ${usage}`);
  if (rest.length) fail(`unexpected argument ${JSON.stringify(rest[0])}`, `usage: ${usage}`);
  if (word === "snapshot") {
    for (const option of Object.keys(values)) fail(`--${option} is not an option of flow dashboard snapshot`, `usage: ${usage}`);
    const { snapshot } = await import("../lib/dashboard/snapshot.mjs");
    console.log(JSON.stringify(snapshot()));
    return;
  }
  let port = values.port === undefined ? undefined : parsePort(values.port, "--port");
  if (DASHBOARD_AGENT_WORDS.includes(word)) {
    if (values.hosted) fail(`--hosted is not an option of flow dashboard ${word}: the LaunchAgent is for the Mac that runs the sessions`, `usage: ${usage}`);
    if (values["restart-on-update"]) fail(`--restart-on-update is not an option of flow dashboard ${word}: the LaunchAgent always has it`, `usage: ${usage}`);
    const agent = await import("../lib/dashboard/agent.mjs");
    if (word === "plist") process.stdout.write(agent.plist({ port }));
    else console.log(agent.install({ port }));
    return;
  }

  if (values.hosted && values["restart-on-update"]) fail("--restart-on-update is not an option of flow dashboard --hosted", "leave it out: a host restarts the server itself");
  // A host says in PORT where it will look for the server.
  if (values.hosted && process.env.PORT) port = parsePort(process.env.PORT, "PORT");
  const { startDashboard, startHosted } = await import("../lib/dashboard/server.mjs");
  // WHY process.exit: a snapshot child may still be waiting for the state lock, for up to
  // 45 s. It is left to end by itself: killed while it reads, it would leave its lock behind.
  const server = await (values.hosted ? startHosted : startDashboard)({
    port, // undefined: the default port
    restartOnUpdate: values["restart-on-update"],
    onUpdate: () => {
      console.log("flow dashboard: its files changed, stopping so that the new ones can start");
      process.exit(0);
    },
  });
  const stop = () => {
    server.stop();
    process.exit(0);
  };
  // The server runs until it is told to stop, so here the signals flow otherwise ignores count.
  // SIGHUP too: a closed terminal must not leave a server behind.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);
  console.log(`flow dashboard: http://localhost:${server.port}${server.isWalled ? " (behind the Google sign-in)" : ""}`);
}

async function pushConfigCommand(args, values, usage) {
  const [address, ...rest] = args;
  for (const option of Object.keys(values)) fail(`--${option} is not an option of flow dashboard push-config`, `usage: ${usage}`);
  if (address === undefined) fail("push-config has no address", "flow dashboard push-config <url of the hosted dashboard>");
  if (rest.length) fail(`unexpected argument ${JSON.stringify(rest[0])}`, `usage: ${usage}`);
  const { writePushConfig } = await import("../lib/dashboard/push.mjs");
  console.log(writePushConfig(address, { isTerminal: Boolean(process.stdin.isTTY && process.stdout.isTTY) }).join("\n"));
}

function planCommand(argv) {
  const usage = COMMANDS.plan.usage;
  const { values, positionals } = parse(argv, { file: { type: "string" } }, usage);
  const [project, ...rest] = positionals;
  if (project === undefined) fail("no project given", `usage: ${usage}`);
  if (rest.length) fail(`unexpected argument ${JSON.stringify(rest[0])}`, `usage: ${usage}`);
  if (values.file === undefined) fail(`plan of ${project} has no --file`, `flow plan ${project} --file <path>`);
  const result = storePlan(project, values.file);
  console.log(`${result.committed ? "stored" : "unchanged:"} plan of ${result.project} (${result.issues} issues)`);
  if (result.releaseChange) console.log(result.releaseChange);
  printTell(result.tell);
}

function phaseCommand(argv) {
  const usage = COMMANDS.phase.usage;
  const { positionals } = parse(argv, {}, usage);
  const [project, phase, ...rest] = positionals;
  if (project === undefined || phase === undefined) fail("project and phase are both needed", `usage: ${usage}`);
  if (rest.length) fail(`unexpected argument ${JSON.stringify(rest[0])}`, `usage: ${usage}`);
  const result = movePhase(project, phase);
  console.log(`${result.project}: ${result.from} → ${result.to}`);
}

// The names whose card changed; the calling session sends "Card updated: …" to each.
function printTell(names) {
  if (names.length) console.log(["tell:", ...names.map((name) => `  ${name}`)].join("\n"));
}

function noteCommand(argv) {
  const usage = COMMANDS.note.usage;
  const { values, positionals } = parse(argv, { text: { type: "string" }, project: { type: "string" } }, usage);
  const [target, ...rest] = positionals;
  if (target === undefined) fail("no note target given", `usage: ${usage}`);
  if (rest.length) fail(`unexpected argument ${JSON.stringify(rest[0])}`, `usage: ${usage}`);
  if (values.text === undefined) fail(`note for ${target} has no --text`, `flow note ${target} --text "<note>"`);
  const result = addNote(target, values.text, { project: values.project });
  console.log(`noted in ${result.where}`);
  printTell(result.tell);
}

function refreshCommand(argv) {
  const usage = COMMANDS.refresh.usage;
  const { positionals } = parse(argv, {}, usage);
  const [target, ...rest] = positionals;
  if (target === undefined) fail("no refresh target given", `usage: ${usage}`);
  if (rest.length) fail(`unexpected argument ${JSON.stringify(rest[0])}`, `usage: ${usage}`);
  const result = refreshCards(target);
  console.log(`rebuilt ${result.rebuilt} card(s) for ${result.target}, ${result.tell.length} changed`);
  printTell(result.tell);
}

// Which arguments each word of flow update takes: [fewest, most].
const UPDATE_WORDS = { on: [0, 0], off: [0, 0], request: [1, 1], status: [0, 1], finish: [1, 1] };

function updateCommand(argv) {
  const usage = COMMANDS.update.usage;
  const { values, positionals } = parse(argv, { commit: { type: "string" }, tag: { type: "string" } }, usage);
  const [word, ...rest] = positionals;
  if (!Object.hasOwn(UPDATE_WORDS, word ?? "")) fail(word === undefined ? "no update command given" : `unknown update command ${JSON.stringify(word)}`, `usage: ${usage}`);
  const [fewest, most] = UPDATE_WORDS[word];
  if (rest.length > most) fail(`unexpected argument ${JSON.stringify(rest[most])}`, `usage: ${usage}`);
  if (rest.length < fewest) fail(`flow update ${word} needs ${word === "request" ? "a project" : "a tag"}`, `usage: ${usage}`);
  for (const option of ["commit", "tag"]) {
    if (word === "request" && values[option] === undefined) fail(`flow update request needs --${option}`, `usage: ${usage}`);
    if (word !== "request" && values[option] !== undefined) fail(`--${option} is not an option of flow update ${word}`, `usage: ${usage}`);
  }
  if (word === "on" || word === "off") {
    setKeeperUpdate(word === "on");
    console.log(`keeper update: ${word}`);
  } else if (word === "request") {
    const { request, existed } = requestUpdate(rest[0], values);
    if (existed) printUpdate(request);
    else console.log(`update ${request.tag}: requested`);
  } else if (word === "finish") {
    printUpdate(finishUpdate(rest[0]));
  } else if (rest.length) {
    printUpdate(requestStatus(rest[0]));
  } else {
    const { on, requests } = updateStatus();
    console.log([`keeper update: ${on ? "on" : "off"}`, ...requests.map(statusLine)].join("\n"));
  }
}

function printUpdate(request) {
  console.log(statusLine(request));
  if (request.status === "done") printTell(request.tell);
}

function main(argv) {
  // Tests must never reach the real state dir, claude binary or ~/.claude.
  if (process.env.NODE_TEST_CONTEXT) {
    const missing = ["FLOW_STATE", "FLOW_CLAUDE", "FLOW_CLAUDE_HOME"].filter((key) => !process.env[key]);
    if (missing.length) fail(`running under node --test without ${missing.join(", ")}`, "set them to temp paths (see test/helpers.mjs)");
  }
  const [name, ...rest] = argv;
  if (name === "--help" || name === "-h" || name === "help") {
    console.log(["usage:", ...commandList()].join("\n"));
    return;
  }
  if (name === undefined) fail("no command given", "run one of the commands above", { detail: commandList() });
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null; // not "constructor" etc.
  if (!command) fail(`unknown command ${JSON.stringify(name)}`, "run one of the commands above", { detail: commandList() });
  return command.run(rest); // a promise for flow dashboard, nothing for the others
}

// WHY: Ctrl-C, or a tool timeout in the calling session, must not kill flow halfway
// through a spawn: that would skip the rollback, the state restore and the lock
// release. With a listener Node does not exit on these signals; the command (which is
// synchronous and bounded by its timeouts) runs to its end, and its own result decides
// the exit code. A Ctrl-C in a terminal also reaches the claude child, which then
// fails, so the spawn rolls back.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {});

try {
  await main(process.argv.slice(2));
} catch (error) {
  const operation = ["flow", Object.hasOwn(COMMANDS, process.argv[2] ?? "") ? process.argv[2] : null].filter(Boolean).join(" ");
  process.stderr.write(`${formatError(operation, error)}\n`);
  // flow init --repo removes what it created when a step after its checks fails.
  for (const dir of error.removed ?? []) process.stderr.write(`removed ${dir}\n`);
  process.exitCode = error instanceof FlowError ? error.code : 1;
}
