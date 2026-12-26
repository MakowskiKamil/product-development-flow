import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { flip, footer, note, rows } from "../dashboard/view.mjs";
import { ROOT } from "./helpers.mjs";

const P = "Planned";
const W = "In progress";
const D = "Done";
const node = (kind, id, title, status, children = []) => ({ kind, id, title, status, children });
const issue = (id, title, status, steps) => node("issue", id, title, status, steps.map(([word, state]) => node("step", `${id}/${word.toLowerCase()}`, word, state)));

// The made-up tree of the design mock, in the shape of a snapshot.
const TREE = [
  node("initiative", "I-4", "Customer onboarding", W, [
    node("project", "P-APP-9", "Signup form fixes", D, [issue("APP-90", "The form keeps what you typed", D, [["Build", D], ["Review", D]])]),
    node("project", "P-APP-12", "Invite flow", W, [
      issue("APP-101", "Invite by email link", W, [["Build", W], ["Review", W]]),
      issue("APP-103", "Reminder after three days", P, [["Build", P], ["Review", P]]),
      issue("APP-104", "Invite log for admins", W, [["Build", D], ["QA", W]]),
    ]),
    node("project", "P-APP-14", "Welcome checklist", P),
  ]),
  node("initiative", "I-6", "Faster test runs", P, [node("project", "P-OPS-3", "Test sharding", P, [issue("OPS-31", "Four shards", P, [["Build", P]])])]),
  node("initiative", "I-2", "Billing export", D, [node("project", "P-APP-5", "CSV export", D, [issue("APP-70", "Export a month", D, [["Build", D]])])]),
  node("initiative", "", "Hygiene", W, [issue("APP-98", "The footer year", W, [["Build", W]]), issue("APP-97", "A typo", D, [["Build", D]])]),
];

// A row as one line: indent, fold state (v open, > folded, . no children), title, id, status.
const lines = (shown) => shown.map((row) => `${"  ".repeat(row.depth)}${row.hasKids ? (row.isOpen ? "v" : ">") : "."} ${row.title} [${row.code}] ${row.status}`);
const byTitle = (shown, title) => shown.find((row) => row.title === title);

const DEFAULT_ROWS = [
  "v Customer onboarding [I-4] In progress",
  "  > Signup form fixes [P-APP-9] Done",
  "  v Invite flow [P-APP-12] In progress",
  "    v Invite by email link [APP-101] In progress",
  "      . Build [] In progress",
  "      . Review [] In progress",
  "    > Reminder after three days [APP-103] Planned",
  "    v Invite log for admins [APP-104] In progress",
  "      . Build [] Done",
  "      . QA [] In progress",
  "  . Welcome checklist [P-APP-14] Planned",
  "v Faster test runs [I-6] Planned",
  "  v Test sharding [P-OPS-3] Planned",
  "    > Four shards [OPS-31] Planned",
  "> Billing export [I-2] Done",
  "v Hygiene [] In progress",
  "  v The footer year [APP-98] In progress",
  "    . Build [] In progress",
  "  > A typo [APP-97] Done",
];

// protects: AC8: the rows of the mock: order, depth, status, ids (none on a step), and the default folding: Done folded, an issue open only while In progress, everything else open
// fails_when: a row is missing, out of order, at another depth, or folded differently
// no_claim: colors and sizes (app.css; checked in a browser by QA)
test("rows() gives the mock's rows with the default folding", () => {
  assert.deepEqual(lines(rows(TREE)), DEFAULT_ROWS);
});

// protects: AC8: a tap folds an open row and opens a folded one, a second tap forgets the choice; rows without an id (Hygiene) keep their own state; Hide done removes Done rows at every level, also inside an open issue; a row folded or opened by hand stays so when its status changes
// fails_when: a flipped row is drawn in its default state, a Done row is shown with Hide done, or a row folded by hand opens because it became Done
// no_claim: that the browser keeps the choices (app.js; checked in a browser by QA)
test("rows() follows the fold state and Hide done", () => {
  const start = rows(TREE);
  let flipped = flip({}, byTitle(start, "Invite flow"));
  flipped = flip(flipped, byTitle(start, "Billing export"));
  flipped = flip(flipped, byTitle(start, "Hygiene"));
  assert.deepEqual(flipped, { "project:P-APP-12": false, "initiative:I-2": true, "initiative:Hygiene": false });
  const changed = rows(TREE, { flipped });
  assert.deepEqual(lines(changed), [
    ...DEFAULT_ROWS.slice(0, 2),
    "  > Invite flow [P-APP-12] In progress",
    ...DEFAULT_ROWS.slice(10, 14),
    "v Billing export [I-2] Done",
    "  > CSV export [P-APP-5] Done",
    "> Hygiene [] In progress",
  ]);
  for (const title of ["Invite flow", "Billing export", "Hygiene"]) flipped = flip(flipped, byTitle(changed, title));
  assert.deepEqual(flipped, {});

  assert.deepEqual(lines(rows(TREE, { hideDone: true })), DEFAULT_ROWS.filter((line) => !line.endsWith(" Done")));

  const project = (status) => [node("project", "P-A-1", "One", status, [issue("A-1", "Issue", D, [["Build", D]])])];
  const folded = flip({}, rows(project(W))[0]);
  assert.equal(rows(project(D), { flipped: folded })[0].isOpen, false);
  assert.equal(rows(project(P), { flipped: folded })[0].isOpen, false);
});

// protects: AC8: the footer's three wordings: the age up to two minutes; after that a warning with the time, with the date too when it was another day; the error line added when a build failed. The age grows from the last answer on while no other comes
// fails_when: old data looks fresh, or an error is shown without the warning
// no_claim: that the clock of the phone is right: a wrong one shifts the shown time, never the age
test("footer() says how old the data is", () => {
  const now = new Date(2026, 11, 24, 14, 32, 30).getTime();
  const status = { format: 1, hash: "a", ageMs: 1_000, receivedAt: now - 1_500 };
  assert.deepEqual(footer(status, now), { text: "Updated 2 s ago", warning: false });
  assert.deepEqual(footer({ ...status, error: "flow dashboard: broken" }, now), { text: "Updated 2 s ago", warning: false });
  assert.deepEqual(footer({ ...status, ageMs: 120_000, receivedAt: now }, now), { text: "Updated 120 s ago", warning: false });
  // no answer for ten minutes
  assert.deepEqual(footer({ ...status, ageMs: 0, receivedAt: now - 600_000 }, now), { text: "Not updated since 14:22.", warning: true });
  assert.deepEqual(footer({ ...status, ageMs: 180_000, receivedAt: now, error: "flow dashboard: broken" }, now), { text: "Not updated since 14:29. flow dashboard: broken", warning: true });
  assert.deepEqual(footer({ ...status, ageMs: 86_400_000, receivedAt: now }, now), { text: "Not updated since 2026-12-23 14:32.", warning: true });
  // before the first good build
  assert.deepEqual(footer(null, now), { text: "", warning: false });
  assert.deepEqual(footer({ hash: null, ageMs: null, receivedAt: now }, now), { text: "", warning: false });
  assert.deepEqual(footer({ hash: null, ageMs: null, receivedAt: now, error: "no state dir" }, now), { text: "Not updated yet. no state dir", warning: true });
});

// protects: AC8: Loading before there is a tree, Nothing here yet for an empty one, Waiting for the Mac on a host without a report, no words when there are rows
// fails_when: an empty tree looks like a page that never loaded, or a host's page says Loading for good
// no_claim: that the hosted server says hosted: true in its status (dashboard-push.test.mjs)
test("note() names what stands in place of the tree", () => {
  assert.equal(note(null, null), "Loading");
  assert.equal(note({ hash: null }, null), "Loading");
  assert.equal(note({ hash: "a" }, []), "Nothing here yet");
  assert.equal(note({ hash: "a" }, TREE), "");
  assert.equal(note({ hash: null, hosted: true }, null), "Waiting for the Mac");
  assert.equal(note({ hash: null, hosted: true }, TREE), "Waiting for the Mac");
  assert.equal(note({ hash: "a", hosted: true }, TREE), "");
});

// protects: AC9: no file of the page writes markup or runs text as code, has an inline script, style or handler (the content security policy would block it), or names another origin
// fails_when: innerHTML, outerHTML, insertAdjacentHTML, document.write, eval, an inline script/style/on… attribute or a //host address appears under dashboard/
// no_claim: that textContent is used for every value; that a string built at run time could not name another origin (the policy's connect-src 'self' blocks that)
test("the page's files write text only and load nothing from elsewhere", () => {
  const dir = path.join(ROOT, "dashboard");
  const files = fs.readdirSync(dir, { recursive: true });
  assert.deepEqual([...files].sort(), ["app.css", "app.js", "index.html", "login.html", "view.mjs"]);
  for (const name of files) {
    const text = fs.readFileSync(path.join(dir, name), "utf8");
    assert.doesNotMatch(text, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new Function/, name);
    assert.doesNotMatch(text, /https?:|["'(=]\s*\/\/|@import/, name);
  }
  for (const name of ["index.html", "login.html"]) assert.doesNotMatch(fs.readFileSync(path.join(dir, name), "utf8"), /\sstyle=|<style|\son\w+=|<script(?![^>]*\ssrc=)/, name);
});

// protects: a page whose session ended goes to the sign-in: app.js reloads on a 401 and on nothing else, and the sign-in page loads no script, so that cannot repeat
// fails_when: the old tree stays on screen, or the sign-in page asks for data and reloads itself for good
// no_claim: that a browser does it (QA)
test("the page reloads on a 401, and the sign-in page has no script", () => {
  const read = (name) => fs.readFileSync(path.join(ROOT, "dashboard", name), "utf8");
  assert.deepEqual(read("app.js").match(/.*location\..*/g), ["  if (response.status === 401) location.reload();"]);
  assert.doesNotMatch(read("login.html"), /<script/);
});
