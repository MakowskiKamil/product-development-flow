#!/usr/bin/env node
// Fake `gh` for tests (FLOW_GH points here). It never reaches GitHub.
// FAKE_GH_ANSWERS names a JSON file: { "pr owner/name": <answer>, "run owner/name": <answer> }
// for `gh pr list -R owner/name …` and `gh run list -R owner/name …`. An answer is
//   rows      an array of objects: printed as gh does, only the fields --json asks for
//   a string  printed on stderr, exit 1 (gh failed)
//   { text }  the text printed as it is, exit 0
// Without an answer there are no rows. Any other command fails.
// Every call is appended to FAKE_GH_LOG, when set, as one JSON line (its arguments).

import fs from "node:fs";

const args = process.argv.slice(2);
const { FAKE_GH_ANSWERS, FAKE_GH_LOG } = process.env;
if (FAKE_GH_LOG) fs.appendFileSync(FAKE_GH_LOG, `${JSON.stringify(args)}\n`);

const option = (name) => args[args.indexOf(name) + 1];
if (!["pr list", "run list"].includes(args.slice(0, 2).join(" "))) {
  console.error(`fake gh: unknown command ${args.join(" ")}`);
  process.exit(1);
}
const answers = FAKE_GH_ANSWERS ? JSON.parse(fs.readFileSync(FAKE_GH_ANSWERS, "utf8")) : {};
const answer = answers[`${args[0]} ${option("-R")}`] ?? [];
if (typeof answer === "string") {
  console.error(answer);
  process.exit(1);
}
const fields = option("--json").split(",");
const pick = (row) => Object.fromEntries(fields.filter((field) => field in row).map((field) => [field, row[field]]));
console.log(answer.text ?? JSON.stringify(answer.map(pick)));
