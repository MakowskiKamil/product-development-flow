// CHANGELOG.md: the form a release section must have, because the project session cuts
// the section out of the file by its heading line and names the release after it.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ROOT } from "./helpers.mjs";

const CHANGELOG = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");

// The sections in file order: [{ heading, text }]. A section starts at a line that begins
// with "## " and ends before the next one, the same rule the cut command uses.
function sectionsOf(changelog) {
  return changelog.split(/^## /m).slice(1).map((part) => {
    const [heading, ...lines] = part.split("\n");
    return { heading, text: lines.join("\n").trim() };
  });
}

// What is wrong with a changelog, one line per problem; [] when it is well formed.
function problemsOf(changelog) {
  const problems = [];
  const seen = new Set();
  let previous = null;
  for (const { heading, text } of sectionsOf(changelog)) {
    if (!text) problems.push(`${heading}: no text`);
    if (seen.has(heading)) problems.push(`${heading}: heading used twice`);
    seen.add(heading);
    const match = heading.match(/^(\d{4}-\d{2}-\d{2})(?:\.([2-9]|[1-9]\d+))?$/);
    if (!match) {
      problems.push(`${heading}: not YYYY-MM-DD or YYYY-MM-DD.<n> with n from 2`);
      continue;
    }
    // The first release of a day has no number, so it counts as 1. Numbers compare as
    // numbers: .10 is newer than .9.
    const current = { heading, date: match[1], n: Number(match[2] ?? 1) };
    if (previous && (current.date > previous.date || (current.date === previous.date && current.n > previous.n))) {
      problems.push(`${heading}: newer than ${previous.heading} above it`);
    }
    previous = current;
  }
  return problems;
}

// The PR numbers a text names; "#10 to #13" names the four of them.
function prNumbersIn(text) {
  const numbers = new Set();
  for (const [, from, to] of text.matchAll(/#(\d+)(?: to #(\d+))?/g)) {
    for (let n = Number(from); n <= Number(to ?? from); n++) numbers.add(n);
  }
  return numbers;
}

// protects: the changelog's header (no version numbers, main only, how to watch releases), the three seeded sections as its oldest ones, and PRs #1 to #13 each named in the section of their release
// fails_when: a header point goes missing, a seeded section is dropped, renamed or reordered, or one of the 13 PRs is named nowhere or in another section
// no_claim: the seeded texts word for word (compared once by hand), that later sections name every PR, or that what a section says is true
test("the changelog has its header and the three seeded sections, with PRs 1 to 13", () => {
  const header = CHANGELOG.split(/^## /m)[0];
  for (const pattern of [/^# Changelog$/m, /named by their date \(UTC\)/, /no version numbers and no compatibility promise/, /`main` is the only supported state/, /`version` in `package\.json` says nothing/, /Watch → Custom → Releases/]) assert.match(header, pattern);
  // The oldest three, not all of them: every release adds a section on top.
  const seeded = sectionsOf(CHANGELOG).slice(-3);
  assert.deepEqual(seeded.map(({ heading }) => heading), ["2026-12-26", "2026-12-16", "2026-11-29"]);
  assert.deepEqual(seeded.map(({ text }) => [...prNumbersIn(text)].sort((a, b) => a - b)), [[8, 9, 10, 11, 12, 13], [2, 3, 4, 5, 6, 7], [1]]);
});

// protects: CHANGELOG.md itself is well formed: every heading a date (or a date with .2, .3, …), none twice, newest first, no empty section
// fails_when: a session adds a section with a wrong, repeated or misplaced heading, or without text
// no_claim: that a heading is the real date of its release, or a real calendar date
test("CHANGELOG.md is well formed", () => {
  assert.deepEqual(problemsOf(CHANGELOG), []);
});

// protects: the check above finds each kind of mistake, and accepts several releases on one day
// fails_when: a wrong heading form, a repeated heading, a wrong order (also within a day, also .10 against .9) or an empty section passes, or a correct changelog is refused
// no_claim: headings inside a code block (they count as headings, as they do for the cut command)
test("a malformed changelog is found out, a well-formed one passes", () => {
  const changelog = (...headings) => `# Changelog\n\nHeader.\n${headings.map((heading) => `\n## ${heading}\n\nText.\n`).join("")}`;
  assert.deepEqual(problemsOf(changelog("2026-01-03", "2026-01-02.10", "2026-01-02.9", "2026-01-02.2", "2026-01-02", "2025-12-31")), []);

  for (const heading of ["2026-1-2", "2026-01-02.1", "2026-01-02.0", "2026-01-02.02", "2026-01-02 Dashboard", "2026-01-02 ", "v1.2.0", "Unreleased"]) {
    assert.deepEqual(problemsOf(changelog(heading)), [`${heading}: not YYYY-MM-DD or YYYY-MM-DD.<n> with n from 2`]);
  }
  assert.deepEqual(problemsOf(changelog("2026-01-02", "2026-01-02")), ["2026-01-02: heading used twice"]);
  assert.deepEqual(problemsOf(changelog("2026-01-02", "2026-01-03")), ["2026-01-03: newer than 2026-01-02 above it"]);
  assert.deepEqual(problemsOf(changelog("2026-01-02", "2026-01-02.2")), ["2026-01-02.2: newer than 2026-01-02 above it"]);
  assert.deepEqual(problemsOf(changelog("2026-01-02.9", "2026-01-02.10")), ["2026-01-02.10: newer than 2026-01-02.9 above it"]);
  assert.deepEqual(problemsOf("# Changelog\n\n## 2026-01-03\n\n## 2026-01-02\n\nText.\n"), ["2026-01-03: no text"]);
  assert.deepEqual(problemsOf("# Changelog\n\n## 2026-01-02\n"), ["2026-01-02: no text"]);
});
