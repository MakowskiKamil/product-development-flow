// What `flow report` takes from session transcripts: the messages a session sent, its
// waits on the owner and the test runs it started, in one pass per transcript.
// WHY so little is kept: a transcript holds everything a session saw. Only times, names,
// tags and the first characters of a push or question leave this file, never the text of
// a message, a reply of the owner or a command.
// The event format is Claude Code's own and can change with any update: a field that is
// missing becomes undefined (printed as n/a), never a guess.

import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { claudeHome, findTranscript } from "./claudeJobs.mjs";
import { firstLine } from "./fail.mjs";

const CHUNK_BYTES = 2 ** 20;
const ASK_LENGTH = 100;

// --- reading ------------------------------------------------------------------------------

// The lines of a file, one at a time: a transcript can be tens of MB.
// WHY not node:readline: it also breaks lines at U+2028 and U+2029, which JSON allows
// inside a string, so it would cut an event in two.
export function* readLines(file) {
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.alloc(CHUNK_BYTES);
    const decoder = new StringDecoder("utf8"); // a character can be split between two chunks
    let rest = "";
    for (let size; (size = fs.readSync(fd, chunk)) > 0; ) {
      const lines = (rest + decoder.write(chunk.subarray(0, size))).split("\n");
      rest = lines.pop();
      yield* lines;
    }
    yield rest + decoder.end();
  } finally {
    fs.closeSync(fd);
  }
}

// The transcripts of these session records. Returns the sessions that have one, as
// [{ record, messages, waits, tests }], and the lines that go under a table's Limits.
export function readTranscripts(records) {
  const home = claudeHome();
  try {
    fs.readdirSync(home);
  } catch (error) {
    return { sessions: [], notes: [`n/a: the transcripts in ${home}: ${firstLine(error)}`] };
  }
  const sessions = [];
  const missing = [];
  const failed = [];
  let skipped = 0;
  for (const record of records) {
    try {
      const file = findTranscript(null, record.sessionId);
      if (!file) {
        missing.push(record.slug);
        continue;
      }
      const { skipped: lines, ...found } = parseTranscript(readLines(file));
      sessions.push({ record, ...found });
      skipped += lines;
    } catch (error) {
      failed.push(`n/a: the transcript of ${record.slug}: ${firstLine(error)}`);
    }
  }
  return {
    sessions,
    notes: [
      ...failed,
      ...(missing.length ? [`Sessions without a transcript: ${missing.join(", ")}`] : []),
      ...(skipped ? [`Transcript lines skipped because they are not JSON: ${skipped}`] : []),
    ],
  };
}

// --- test runs ----------------------------------------------------------------------------

// What may follow a runner's name. WHY not \b: `jest-worker` and `vitest.config.ts` are
// other words, but `(cd web && jest)` is a run.
const END = String.raw`(?![\w./:-])`;
// Each regex is matched against the start of a piece from commandPieces.
// The other playwright commands (install, show-report) run no tests.
const PLAYWRIGHT = new RegExp(`^playwright test${END}`);
// These three run the tests with or without further words.
const VITEST = new RegExp(`^vitest${END}`);
const JEST = new RegExp(`^jest${END}`);
const MOCHA = new RegExp(`^mocha${END}`);
// The whole word: --test-reporter alone starts no test run.
const NODE_TEST = new RegExp(`^node (.* )?--test${END}`);
// A script's name is all the command says about what it runs, so the name has to tell.
const NPM_SCRIPT = new RegExp(String.raw`^npm (--prefix \S+ )?(test${END}|run \S*(test|e2e))`);

// In this order: a command that starts two runners is one row, of the first kind here.
const KINDS = [
  ["playwright", PLAYWRIGHT],
  ["vitest", VITEST],
  ["jest", JEST],
  ["mocha", MOCHA],
  ["node-test", NODE_TEST],
  ["npm-script", NPM_SCRIPT],
];

// What can stand before a runner and leave it the command that runs: the start of a group
// or subshell, NAME=value, npx, time, exec.
const LEADING_WORDS = /^([({]\s*|(npx|time|exec|[A-Za-z_]\w*=("[^"]*"|'[^']*'|[^\s"'])*)\s+)*/;

// The start of a heredoc: <<WORD, <<-WORD, <<'WORD'. Not <<<, which takes its text from
// the same line.
const HEREDOC = /(?<!<)<<(-?)[ \t]*\\?(["']?)([\w.-]+)\2/g;

// The lines of a shell command without the bodies of its heredocs: text, not commands.
function commandLines(command) {
  const lines = command.split(/\r?\n/);
  const kept = [];
  for (let at = 0; at < lines.length; at += 1) {
    kept.push(lines[at]);
    for (const [, dash, , word] of lines[at].matchAll(HEREDOC)) {
      const end = lines.findIndex((line, index) => index > at && (dash ? line.replace(/^\t+/, "") : line) === word);
      // WHY go on without an end: then it was no heredoc (1<<2), and the lines count.
      if (end !== -1) at = end;
    }
  }
  return kept;
}

// The simple commands of a shell command, each from its runner on, single-spaced.
// WHY only the start of a piece counts: `grep "npm test" .` and `git commit -m "fix
// vitest"` name a runner without starting it.
function commandPieces(command) {
  const pieces = commandLines(command).flatMap((line) => line.split(/&&|[;|\r]/));
  return pieces.map((piece) =>
    piece
      .trim()
      .replace(LEADING_WORDS, "")
      .replace(/^[^\s"'=]*\//, "") // ./node_modules/.bin/vitest → vitest
      .replace(/\s+/g, " "),
  );
}

// The kind of test run a shell command starts, or undefined.
export function testKind(command) {
  const pieces = commandPieces(command);
  return KINDS.find(([, regex]) => pieces.some((piece) => regex.test(piece)))?.[0];
}

// --- events -------------------------------------------------------------------------------

const asString = (value) => (typeof value === "string" ? value : "");

function blocks(event, type, kind) {
  const content = event.type === type ? event.message?.content : undefined;
  return Array.isArray(content) ? content.filter((block) => block?.type === kind) : [];
}

// Who sent the text this event brings into the session (human, peer, task-notification),
// and the text. An event that arrived while the session was busy is stored as a queued
// attachment instead of a user event, with the same origin.
function incoming(event) {
  if (event.type === "user") return { origin: event.origin?.kind, text: asString(event.message?.content) };
  if (event.type === "attachment" && event.attachment?.type === "queued_command") {
    return { origin: event.attachment.origin?.kind, text: asString(event.attachment.prompt) };
  }
  return {};
}

// The command a task notification is about and its exit code, undefined without one.
// WHY the end of the summary: before it the summary quotes the command's description.
function parseNotification(text) {
  const code = text.match(/exit code (\d+)\)?\s*<\/summary>/)?.[1];
  return { id: text.match(/<tool-use-id>([^<]*)<\/tool-use-id>/)?.[1], code: code && Number(code) };
}

// The leading [WORD] of a message, undefined without one.
const tagOf = (message) => asString(message).match(/^\s*(\[[A-Z]+\])/)?.[1];

// WHY code points: a cut inside an emoji would leave half a character.
const askOf = (text) => [...asString(text)].slice(0, ASK_LENGTH).join("");

// lines: the lines of one transcript, in file order. Times are epoch ms, undefined when an
// event has none. Returns:
//   messages  [{ time, to, tag }], to is the name the session sent to
//   waits     [{ asked, via, ask, answered, by }]
//   tests     [{ kind, started, background, ended, result }]
//   skipped   how many lines are not JSON
export function parseTranscript(lines) {
  const messages = [];
  const waits = [];
  const tests = [];
  let skipped = 0;

  let wait; // the open one
  const questions = new Set(); // ids of the questions asked since it opened
  const runs = new Map(); // test runs without an end yet, by the id of their tool call

  const calls = {
    SendMessage: ({ input }, time) => messages.push({ time, to: input?.to, tag: tagOf(input?.message) }),
    PushNotification: ({ input }, time) => ask("push", input?.message, time),
    AskUserQuestion: ({ id, input }, time) => {
      ask("question", input?.questions?.[0]?.question, time);
      questions.add(id);
    },
    Bash: ({ id, input }, time) => {
      const kind = testKind(asString(input?.command));
      if (!kind) return;
      const run = { kind, started: time, background: input.run_in_background === true ? "yes" : "no" };
      tests.push(run);
      runs.set(id, run);
    },
  };

  function ask(via, text, time) {
    if (wait) return;
    wait = { asked: time, via, ask: askOf(text) };
    waits.push(wait);
    questions.clear();
  }

  function answer(by, time) {
    if (wait) Object.assign(wait, { answered: time, by });
    wait = undefined;
  }

  function end(id, time, result) {
    Object.assign(runs.get(id), { ended: time, result });
    runs.delete(id);
  }

  for (const line of lines) {
    if (line.trim() === "") continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    if (event === null || typeof event !== "object") continue;
    const parsed = Date.parse(event.timestamp);
    const time = Number.isNaN(parsed) ? undefined : parsed;

    for (const call of blocks(event, "assistant", "tool_use")) {
      if (Object.hasOwn(calls, call.name)) calls[call.name](call, time);
    }
    for (const { tool_use_id: id, is_error: failed } of blocks(event, "user", "tool_result")) {
      if (questions.has(id) && !failed) answer("question", time);
      const run = runs.get(id);
      if (!run) continue;
      // Claude Code can move a running call to the background (past its time-out, or to
      // deliver a message): then this result is not the run's end, the notification is.
      if (run.background === "no" && event.toolUseResult?.backgroundTaskId) run.background = "moved";
      if (run.background === "no") end(id, time, failed ? "error" : "ok");
    }
    const { origin, text } = incoming(event);
    if (origin === "human") answer("typed", time);
    if (origin === "task-notification") {
      const { id, code } = parseNotification(text);
      if (runs.has(id)) end(id, time, code === undefined ? undefined : code === 0 ? "ok" : "error");
    }
  }
  return { messages, waits, tests, skipped };
}
