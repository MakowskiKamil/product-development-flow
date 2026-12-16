// The machine load log: `flow load sample` appends one line of load, memory, test
// processes and running sessions to a CSV file per month; a LaunchAgent runs it every
// five minutes (`flow load plist` and `flow load install` print it, never install it).
// WHY outside lib/state.mjs's store: that commits every write, which would be 288
// commits a day. The sampler takes no lock, runs no git and writes nothing in the state
// dir, so it keeps sampling whatever the flow commands and the keeper are doing.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { render } from "./cards.mjs";
import { FlowError, fail, formatError, testFault } from "./fail.mjs";
import { onPath, quote, refuseWorktreeCheckout, xmlEscape } from "./launchd.mjs";
import { recordPath } from "./records.mjs";
import { now, stateDir } from "./state.mjs";

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const LABEL = "com.product-dev-flow.load";

// How often launchd takes a sample. A change reaches launchd only when the owner renders
// and bootstraps the plist again.
export const SAMPLE_INTERVAL_S = 300;

// The one list of columns: the header line and the order of a sample's cells.
// "MB" is MiB (2^20 bytes), floored.
export const COLUMNS = ["time", "load1", "load5", "load15", "swapMB", "freeMB", "browsers", "playwright", "unitTests", "build", "review", "qa", "coord"];
const HEADER = COLUMNS.join(",");
const MIB = 2 ** 20;

// --- counting processes ---------------------------------------------------------------

// These two are the regexes of the earlier hand-started sampler, unchanged, so the
// counts compare with its numbers. Known limits: an idle persistent browser counts, and
// one WebKit browser is several processes.
const BROWSER = /headless_shell|ms-playwright\/(chromium|webkit|firefox)/;
const PLAYWRIGHT = /playwright(\.js)? test|@playwright\/test.*cli/;
// A browser's helpers (gpu, utility, renderer) carry --type=; only its main process counts.
const BROWSER_HELPER = /--type=/;

// Unit tests are counted by process, not by what text started them: a suite run by a
// script, in the background or through `npm test` is a node process all the same. The
// npm and sh wrappers around it are not node by name, so they are not counted.
const NODE = /(^|\/)node\d*$/;
// WHY the end of the word: --test-reporter or --test-name-pattern alone is not a test run.
const TEST_FLAG = /(^|\s)--test(=|\s|$)/;
// WHY whole path segments: `.bin/vitest` and `vitest/dist/…` are runners, `jest-worker/` is not.
const TEST_TOOL = /(^|\/|\s)(vitest|jest|mocha)(\/|\s|$)/;
// WHY a whole path segment: `test/run-all.js` is a suite, `latest/` and `contest/` are not.
const TEST_DIR = /(^|\/|\s)(test|tests|__tests__)\//;

// psLines: one command line per process. Returns counts only: a command line can carry
// tokens and paths, so none of its text may leave this function.
export function countProcesses(psLines) {
  const counts = { browsers: 0, playwright: 0, unitTests: 0 };
  for (const line of psLines) {
    const command = line.trim();
    if (BROWSER.test(command) && !BROWSER_HELPER.test(command)) counts.browsers += 1;
    if (PLAYWRIGHT.test(command)) counts.playwright += 1;
    else if (NODE.test(command.split(/\s/, 1)[0]) && [TEST_FLAG, TEST_TOOL, TEST_DIR].some((regex) => regex.test(command))) counts.unitTests += 1;
  }
  return counts;
}

// --- memory -----------------------------------------------------------------------------

// `sysctl -n vm.swapusage`: "total = 2048.00M  used = 497.69M  free = …" → 497.
// The decimal sign follows the shell's locale (a comma in many), hence [.,].
export function parseSwap(text) {
  const match = text.match(/used = (\d+)([.,]\d+)?M/);
  if (!match) throw new Error("no `used = <n>M` in the sysctl output");
  return Number(match[1]);
}

// `vm_stat`: the memory macOS can hand out without swapping, in MiB. Purgeable pages are
// left out: they sit inside active and inactive and would count twice.
export function parseVmStat(text) {
  const number = (regex, what) => {
    const match = text.match(regex);
    if (!match) throw new Error(`no ${what} in the vm_stat output`);
    return Number(match[1]);
  };
  const pageSize = number(/page size of (\d+) bytes/, "page size");
  const pages = ["free", "inactive", "speculative"].reduce((sum, name) => sum + number(new RegExp(`^Pages ${name}:\\s+(\\d+)`, "m"), `"Pages ${name}"`), 0);
  return Math.floor((pages * pageSize) / MIB);
}

// --- sessions -----------------------------------------------------------------------------

const ROLE_COLUMN = new Map([
  ["build", "build"],
  ["review", "review"],
  ["qa", "qa"],
  ["initiative", "coord"],
  ["project", "coord"],
  ["hygiene", "coord"],
]);

// The sessions that exist at this moment (not the ones that are testing), by role.
export function sessionCounts(records) {
  const counts = { build: 0, review: 0, qa: 0, coord: 0 };
  for (const record of records) {
    const column = ROLE_COLUMN.get(record.role);
    if (record.status === "running" && column) counts[column] += 1;
  }
  return counts;
}

// Read without the lock, like the keeper: every record is written by temp file + rename,
// so a read never sees half a file.
function readRecords() {
  const dir = stateDir();
  if (!fs.existsSync(dir)) fail(`no state dir at ${dir}`, `set FLOW_STATE or create ${dir}`);
  const sessions = path.join(dir, "sessions");
  if (!fs.existsSync(sessions)) return []; // a new state dir: no session yet
  const records = [];
  for (const slug of fs.readdirSync(sessions)) {
    const file = path.join(dir, recordPath(slug));
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      // Not a session folder, or one a failed command rolled back since the listing.
      if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
      throw error;
    }
    try {
      records.push(JSON.parse(text));
    } catch {
      // WHY fail the reading instead of skipping the record: an empty cell says the
      // count is unknown, a count that is one short says nothing.
      fail(`${file} is not valid JSON`, "fix the file by hand, or restore it from the state dir's git history");
    }
  }
  return records;
}

// --- the log ------------------------------------------------------------------------------

// Next to the state dir, never inside it (the state store commits what it finds there).
function loadDir() {
  return path.resolve(process.env.FLOW_LOAD || path.join(path.dirname(stateDir()), "load"));
}

export function csvLine(values) {
  return COLUMNS.map((column) => values[column] ?? "").join(",");
}

// Makes sure the month's file exists with our header. Returns what must come before the
// next line: a newline when the last write was cut off (a full disk), else nothing.
function prepareFile(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let fd;
  try {
    fd = fs.openSync(file, "wx"); // fails if the file exists
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const text = fs.readFileSync(file, "utf8");
    if (text !== "") {
      if (text.split("\n", 1)[0] !== HEADER) fail(`${file} has the header of another flow version`, `move it aside (mv ${file} ${file}.old)`);
      return text.endsWith("\n") ? "" : "\n";
    }
    fd = fs.openSync(file, "r+");
  }
  try {
    // WHY position 0 and not an append: two samplers that both find the file new then
    // write the same bytes to the same place, so there is one header.
    fs.writeSync(fd, `${HEADER}\n`, 0);
  } finally {
    fs.closeSync(fd);
  }
  return "";
}

// One reading of a sample. When it fails its cells stay empty and stderr says why; the
// other readings still make it into the log.
function reading(name, fix, read) {
  try {
    return read();
  } catch (error) {
    const reason = String(error.message).trim().split("\n")[0];
    process.stderr.write(`${formatError("load sample", new FlowError(`${name} unavailable: ${reason}`, error instanceof FlowError ? error.fix : fix))}\n`);
    return {};
  }
}

// Takes one sample and appends it as one line. Prints nothing when every reading works.
// run: stands in for execFileSync in tests.
export function sample({ run = execFileSync } = {}) {
  // Absolute tool paths: launchd's PATH decides nothing. SIGKILL: a hung tool must not
  // hold up the sampler, because launchd starts no second run while one is going.
  const output = (bin, args) => run(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 16 * MIB });

  const time = now();
  const dir = loadDir();
  const file = path.join(dir, `${time.slice(0, 7)}.csv`);
  const write = (step) => {
    try {
      return step();
    } catch (error) {
      if (error instanceof FlowError) throw error;
      fail(`cannot write ${file}: ${error.message}`, `make ${dir} a directory you can write to, or set FLOW_LOAD to one`);
    }
  };

  // Before the readings, so a log that cannot be written says only that.
  const separator = write(() => prepareFile(file));
  const [load1, load5, load15] = os.loadavg().map((load) => load.toFixed(2));
  const values = {
    time,
    load1,
    load5,
    load15,
    ...reading("swapMB", "this column is macOS-only (sysctl)", () => {
      testFault("load-swap");
      return { swapMB: parseSwap(output("/usr/sbin/sysctl", ["-n", "vm.swapusage"])) };
    }),
    ...reading("freeMB", "this column is macOS-only (vm_stat)", () => {
      testFault("load-free");
      return { freeMB: parseVmStat(output("/usr/bin/vm_stat", [])) };
    }),
    ...reading("processes", "check /bin/ps", () => {
      testFault("load-ps");
      return countProcesses(output("/bin/ps", ["-axww", "-o", "command"]).split("\n"));
    }),
    ...reading("sessions", `check ${stateDir()}`, () => sessionCounts(readRecords())),
  };
  write(() => fs.appendFileSync(file, `${separator}${csvLine(values)}\n`));
}

// --- LaunchAgent ------------------------------------------------------------------------------

// The sampler must read and write where this shell's flow does, and launchd passes on
// nothing of the shell's environment, so FLOW_STATE and FLOW_LOAD go into the plist.
function environmentXml() {
  const set = ["FLOW_STATE", "FLOW_LOAD"].filter((key) => process.env[key]);
  for (const key of set) {
    if (!path.isAbsolute(process.env[key])) fail(`${key} is ${JSON.stringify(process.env[key])}, a relative path; launchd would look for it in another directory`, "export an absolute path");
  }
  // A comment and not an empty string: render() shows an empty value as a dash.
  if (!set.length) return "<!-- Neither FLOW_STATE nor FLOW_LOAD was set when this was rendered: the default paths. -->";
  return ["<key>EnvironmentVariables</key>", "  <dict>", ...set.map((key) => `    <key>${key}</key><string>${xmlEscape(process.env[key])}</string>`), "  </dict>"].join("\n");
}

// PATH's node first: process.execPath can be a versioned path that an upgrade deletes.
function nodePath() {
  return onPath("node") ?? process.execPath;
}

// The rendered plist. word: the command the owner ran, for the refusal's fix line.
export function plist(word = "plist") {
  refuseWorktreeCheckout(REPO, (main) => `node ${quote(path.join(main, "bin", "flow.mjs"))} load ${word}   (from the main checkout ${main})`);
  const name = `${LABEL}.plist.template`;
  const text = render(
    fs.readFileSync(path.join(REPO, "templates", name), "utf8"),
    {
      node: xmlEscape(nodePath()),
      repo: xmlEscape(fs.realpathSync(REPO)),
      home: xmlEscape(os.homedir()),
      interval: SAMPLE_INTERVAL_S,
      environment: environmentXml(),
    },
    `templates/${name}`,
  );
  if (!onPath("node")) process.stderr.write(`node is not on PATH; the plist uses ${process.execPath}, which a node upgrade may delete\n`);
  return text;
}

// The lines the owner runs. Prints, never runs: launchd changes are the owner's.
export function install() {
  plist("install"); // refuses here, not in the owner's terminal
  const home = os.homedir();
  const target = path.join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
  const domain = `gui/${process.getuid()}`;
  const flow = path.join(fs.realpathSync(REPO), "bin", "flow.mjs");
  const dir = loadDir();
  return [
    "Nothing was installed; run these yourself.",
    "",
    `load dir: ${dir}`,
    // Prose up here, not a comment between the commands: those lines get pasted.
    "Already installed? Run the turn-off lines below first.",
    "",
    "Install the load sampler (writes the plist, starts it, takes the first sample):",
    "",
    `${quote(nodePath())} ${quote(flow)} load plist > ${quote(target)}`,
    `launchctl enable ${domain}/${LABEL}`,
    `launchctl bootstrap ${domain} ${quote(target)}`,
    "",
    "Check it ran (state, last exit code, samples, log; an empty log is a healthy one):",
    "",
    `launchctl print ${domain}/${LABEL}`,
    `tail -n 3 ${quote(path.join(dir, `${now().slice(0, 7)}.csv`))}`,
    `tail -n 20 ${quote(path.join(home, "Library", "Logs", "flow-load.log"))}`,
    "",
    "Turn the load sampler off again:",
    "",
    `launchctl bootout ${domain}/${LABEL}`,
    // WHY disable: its plist stays in LaunchAgents, and launchd would load it again at
    // the next login.
    `launchctl disable ${domain}/${LABEL}`,
  ].join("\n");
}
