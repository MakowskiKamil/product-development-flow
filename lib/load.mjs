// The machine load log: `flow load sample` appends one line of load, memory, test
// processes and running sessions to a CSV file per month; a LaunchAgent runs it every
// five minutes (`flow load plist` and `flow load install` print it, never install it).
// `flow load [<period>]` summarizes the samples of a period.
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
// A newest sample older than this means the sampler may have stopped.
const STALE_AFTER_S = 3 * SAMPLE_INTERVAL_S;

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

// Where the LaunchAgent's plist sends the sampler's output.
function logFile() {
  return path.join(os.homedir(), "Library", "Logs", "flow-load.log");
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

// --- the summary --------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_FILE = /^\d{4}-\d{2}\.csv$/;
const PEAKS = 5;
const PERIODS_AND_COMMANDS = "periods: today | yesterday | <n>d | YYYY-MM-DD | YYYY-MM | YYYY-MM-DD..YYYY-MM-DD; commands: sample | plist | install";

// Local midnight at the start of a day, as an epoch instant. undefined when the calendar
// has no such day: Date would silently turn February 30th into March 2nd.
function dayStart(year, month, day) {
  const date = new Date(year, month - 1, day);
  const exists = date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
  return exists ? date.getTime() : undefined;
}

// Local midnight `offset` days after the day that holds `instant`. Calendar days and not
// 24-hour steps: a day with a clock change has 23 or 25 hours.
function midnight(instant, offset) {
  const date = new Date(instant);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime();
}

// Each form of a period: what it looks like, and its first and last instant. A handler
// returns undefined for a text that has the form but names no period (2026-13, 0d).
const PERIOD_FORMS = [
  [/^today$/, (now) => ({ from: midnight(now, 0), to: midnight(now, 1) - 1 })],
  [/^yesterday$/, (now) => ({ from: midnight(now, -1), to: midnight(now, 0) - 1 })],
  // WHY the 0: a huge n would leave the range of Date, and no sample is older than 1970.
  [/^(\d+)d$/, (now, n) => (Number(n) >= 1 ? { from: Math.max(0, now - Number(n) * DAY_MS), to: now } : undefined)],
  [/^(\d{4})-(\d{2})-(\d{2})$/, (now, ...date) => days(date, date)],
  [
    /^(\d{4})-(\d{2})$/,
    (now, year, month) => {
      const from = dayStart(Number(year), Number(month), 1);
      return from === undefined ? undefined : { from, to: new Date(Number(year), Number(month), 1).getTime() - 1 };
    },
  ],
  [/^(\d{4})-(\d{2})-(\d{2})\.\.(\d{4})-(\d{2})-(\d{2})$/, (now, ...dates) => days(dates.slice(0, 3), dates.slice(3))],
];

function days(first, last) {
  const from = dayStart(...first.map(Number));
  const lastStart = dayStart(...last.map(Number));
  if (from === undefined || lastStart === undefined || from > lastStart) return undefined;
  return { from, to: midnight(lastStart, 1) - 1 };
}

// text → { from, to }: epoch milliseconds, both inside the period. Days are local (TZ).
// now: an epoch instant.
export function parsePeriod(text, now) {
  for (const [regex, handler] of PERIOD_FORMS) {
    const match = text.match(regex);
    const period = match && handler(now, ...match.slice(1));
    if (period) return period;
  }
  return fail(`${JSON.stringify(text)} is neither a period nor a command`, PERIODS_AND_COMMANDS);
}

// One month file's text → its samples and the numbers of the lines that are none.
// A sample is { time: epoch ms, <column>: number, or null for an empty cell }; a column
// the file's own header lacks is absent from it, so files of other versions stay readable.
export function parseLog(text) {
  const lines = text.split("\n");
  // What follows the last newline: nothing, or a line whose write was cut off. The cut-off
  // line is no sample even when it has all its fields: its last number may lack digits.
  const partial = lines.length > 1 && lines.pop() !== "";
  const header = lines[0].split(",");
  const columns = COLUMNS.filter((column) => column !== "time" && header.includes(column)).map((column) => [column, header.indexOf(column)]);
  const timeIndex = header.indexOf("time");

  const samples = [];
  const skipped = [];
  lines.slice(1).forEach((line, index) => {
    const cells = line.split(",");
    const sample = { time: Date.parse(cells[timeIndex]) };
    for (const [column, at] of columns) sample[column] = cells[at] === "" ? null : Number(cells[at]?.trim() || NaN);
    const valid = cells.length === header.length && Object.values(sample).every((value) => value === null || Number.isFinite(value));
    if (valid) samples.push(sample);
    else skipped.push(index + 2); // the header is line 1
  });
  if (partial) skipped.push(lines.length + 1);
  return { samples, skipped };
}

// The quantile rule of the earlier hand-started sampler's summary, unchanged, so the
// numbers compare with its numbers.
export function quantile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

// Everything is undefined when the column has no value in these samples.
function spread(samples, column) {
  const sorted = samples.map((sample) => sample[column]).filter((value) => value != null).sort((a, b) => a - b);
  return { values: sorted.length, low: sorted[0], median: quantile(sorted, 0.5), p90: quantile(sorted, 0.9), peak: sorted.at(-1) };
}

// rows: samples of the month files; the period picks the ones that count.
export function summarize(rows, { from, to }, cores) {
  const samples = rows.filter(({ time }) => time >= from && time <= to).sort((a, b) => a.time - b.time);
  const daytime = samples.filter(({ time }) => {
    const hour = new Date(time).getHours();
    return hour >= 8 && hour < 20;
  });
  const measures = Object.fromEntries(COLUMNS.slice(1).map((column) => [column, spread(samples, column)]));
  return {
    count: samples.length,
    first: samples[0]?.time,
    last: samples.at(-1)?.time,
    cores,
    measures,
    daytime: { count: daytime.length, load1: spread(daytime, "load1") },
    above: samples.filter(({ load1 }) => load1 > cores).length,
    // Only cells that are empty: a column the header lacks was never read, so the
    // sampler's log has nothing to say about it.
    empty: COLUMNS.slice(1)
      .map((column) => ({ column, count: samples.filter((sample) => sample[column] === null).length }))
      .filter(({ count }) => count > 0),
    // The sort keeps the order of equal loads, and the samples are in time order.
    peaks: [...samples].sort((a, b) => (b.load1 ?? -1) - (a.load1 ?? -1)).slice(0, PEAKS),
  };
}

const localDate = (time) => {
  const date = new Date(time);
  return [String(date.getFullYear()).padStart(4, "0"), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
};
const localMinute = (time) => {
  const date = new Date(time);
  return `${localDate(time)} ${[date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":")}`;
};
const asLoad = (value) => (value == null ? "—" : value.toFixed(2));
const asInteger = (value) => (value == null ? "—" : String(Math.floor(value)));

// files: the names of the files read; skipped: [{ file, line }]; log: the sampler's log.
export function formatSummary({ count, first, last, cores, measures, daytime, above, empty, peaks }, { files, skipped, log }) {
  const measure = (label, value) => `${`${label}:`.padEnd(42)} ${value}`;
  const loads = ({ median, p90, peak }) => [median, p90, peak].map(asLoad).join(" / ");
  const integers = (...values) => values.map(asInteger).join(" / ");
  const { load1, load5, swapMB, freeMB, browsers, playwright, unitTests } = measures;
  return [
    `load log: ${count} samples, ${localMinute(first)} to ${localMinute(last)} local, ${cores} cores (files: ${files.join(", ")})`,
    ...(skipped.length ? [`${skipped.length} lines skipped (first: ${skipped[0].file}:${skipped[0].line})`] : []),
    measure("load1 median / p90 / peak, whole period", loads(load1)),
    measure("load1 median / p90 / peak, 08:00-20:00", `${loads(daytime.load1)} (${daytime.count} samples)`),
    measure(`samples with load1 above ${cores} cores`, load1.values ? `${Math.round((100 * above) / load1.values)}% (${above})` : "—"),
    measure("load5 median / p90 / peak", loads(load5)),
    measure("swap MB median / peak", integers(swapMB.median, swapMB.peak)),
    measure("free MB median / low", integers(freeMB.median, freeMB.low)),
    measure("headless browsers median / peak", integers(browsers.median, browsers.peak)),
    measure("playwright runners median / peak", integers(playwright.median, playwright.peak)),
    measure("unit test processes median / peak", integers(unitTests.median, unitTests.peak)),
    ...empty.map(({ column, count: without }) => `(${without} samples without ${column}; see ${log})`),
    `peaks (${PEAKS} highest load1):`,
    ...peaks.map((sample) =>
      [
        `  ${localMinute(sample.time)}`,
        `load1 ${asLoad(sample.load1)}`,
        `swap ${asInteger(sample.swapMB)} MB`,
        ...["browsers", "playwright", "unitTests"].map((column) => `${column} ${asInteger(sample[column])}`),
        `sessions ${["build", "review", "qa", "coord"].map((role) => `${role} ${asInteger(sample[role])}`).join(" / ")}`,
      ].join("  "),
    ),
  ].join("\n");
}

// A file that cannot be read stops the summary: numbers without it would look complete.
function readOrFail(file, read) {
  try {
    return read(file);
  } catch (error) {
    return fail(`cannot read ${file}: ${error.message.split(",")[0]}`, `ls -l ${file}`);
  }
}

// The names of the month files, oldest first; none when the dir does not exist yet.
function monthFiles(dir) {
  const names = readOrFail(dir, () => {
    try {
      return fs.readdirSync(dir);
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  });
  return names.filter((name) => MONTH_FILE.test(name)).sort();
}

function readMonths(dir, names) {
  const samples = [];
  const skipped = [];
  for (const name of names) {
    const month = parseLog(readOrFail(path.join(dir, name), (file) => fs.readFileSync(file, "utf8")));
    for (const sample of month.samples) samples.push(sample);
    for (const line of month.skipped) skipped.push({ file: name, line });
  }
  return { samples, skipped };
}

// What to do about a period without samples: the first of these that applies.
function noSamplesFix(dir, names, time) {
  if (!names.length) return "flow load install";
  const times = readMonths(dir, names).samples.map((sample) => sample.time).sort((a, b) => a - b);
  if (!times.length) return `the load dir has files but no sample line yet: ${names.join(", ")}`;
  const newest = times.at(-1);
  if (time - newest > STALE_AFTER_S * 1000) return `launchctl print gui/${process.getuid()}/${LABEL} (last sample ${localMinute(newest)} local)`;
  return `flow load ${localDate(times[0])}..${localDate(newest)}`;
}

// The printed summary of a period. Reads only <YYYY-MM>.csv files, so one that was moved
// aside (<YYYY-MM>.csv.old) is left out.
export function summary(text = "today") {
  const time = Date.parse(now());
  const period = parsePeriod(text, time);
  const dir = loadDir();
  const names = monthFiles(dir);
  // The files are UTC months, the days of a period are local: a day can touch two files.
  const [firstMonth, lastMonth] = [period.from, period.to].map((instant) => new Date(instant).toISOString().slice(0, 7));
  const files = names.filter((name) => name.slice(0, 7) >= firstMonth && name.slice(0, 7) <= lastMonth);

  const { samples, skipped } = readMonths(dir, files);
  const result = summarize(samples, period, os.cpus().length);
  if (!result.count) {
    const missing = firstMonth === lastMonth ? `${firstMonth}.csv` : `file from ${firstMonth}.csv to ${lastMonth}.csv`;
    const looked = files.length ? files.map((name) => path.join(dir, name)).join(", ") : `${dir} (no ${missing})`;
    fail(`no samples for ${text} in ${looked}`, noSamplesFix(dir, names, time));
  }
  return formatSummary(result, { files, skipped, log: logFile() });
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
    `tail -n 20 ${quote(logFile())}`,
    "",
    "Turn the load sampler off again:",
    "",
    `launchctl bootout ${domain}/${LABEL}`,
    // WHY disable: its plist stays in LaunchAgents, and launchd would load it again at
    // the next login.
    `launchctl disable ${domain}/${LABEL}`,
  ].join("\n");
}
