// flow dashboard snapshot: the hierarchy as one JSON object, initiative → project →
// issue → step, each with exactly one status: Planned, In progress or Done.
// The only dashboard code that reads the state dir, in one lock hold (see readLocked).
// It writes nothing and never calls claude: a status is what flow's own records say.

import { createHash } from "node:crypto";
import { HYGIENE_ID, ISSUE_ROLES } from "../ids.mjs";
import { listRecords } from "../records.mjs";
import { now, readLocked } from "../state.mjs";
import { byId, readHierarchy } from "../tree.mjs";

// Changes whenever the shape below changes, so a server never shows a tree it misreads.
export const FORMAT = 1;

export const PLANNED = "Planned";
export const IN_PROGRESS = "In progress";
export const DONE = "Done";

const STEP_TITLES = { build: "Build", review: "Review", qa: "QA" };
// Any other phase, or none, is Planned: nothing is being built yet.
const PHASE_STATUS = { running: IN_PROGRESS, closed: DONE };

export function snapshot() {
  const tree = readLocked("flow dashboard snapshot", buildTree);
  // generatedAt stays outside the hash: the same tree must give the same hash.
  const hash = createHash("sha256").update(JSON.stringify(tree)).digest("hex");
  return { format: FORMAT, generatedAt: now(), hash, tree };
}

function node(kind, id, title, status, children = []) {
  return { kind, id, title, status, children };
}

// The status of a row that has none of its own: an issue, an initiative, Hygiene.
function statusOf(children) {
  if (children.every((child) => child.status === PLANNED)) return PLANNED; // also: no children
  if (children.every((child) => child.status === DONE)) return DONE;
  return IN_PROGRESS;
}

// Oldest first. Two sessions started in the same second fall back to the slug (-2, -10).
function byAge(a, b) {
  return String(a.createdAt).localeCompare(String(b.createdAt)) || byId(a.slug, b.slug);
}

function stepNode(issue, role, sessions) {
  const newest = sessions.filter((record) => record.role === role).at(-1);
  let status = PLANNED;
  if (newest) status = ["done", "archived"].includes(newest.status) ? DONE : IN_PROGRESS;
  return node("step", `${issue}/${role}`, STEP_TITLES[role], status);
}

// entry: the issue's plan entry, or null for an issue that only has sessions.
function issueNode(id, entry, records) {
  const sessions = records.filter((record) => record.issue === id).sort(byAge);
  const steps = ISSUE_ROLES.filter((role) => (entry && entry[role] !== "skip") || sessions.some((record) => record.role === role));
  const children = steps.map((role) => stepNode(id, role, sessions));
  return node("issue", id, entry?.title ?? sessions[0]?.name ?? id, statusOf(children), children);
}

// The plan's issues in the plan's order, then those only the records know, by id.
function issueNodes(entries, records) {
  const planned = new Set(entries.map((entry) => entry.id));
  const others = [...new Set(records.map((record) => record.issue))].filter((id) => !planned.has(id)).sort(byId);
  return [...entries.map((entry) => issueNode(entry.id, entry, records)), ...others.map((id) => issueNode(id, null, records))];
}

function buildTree(ctx) {
  const { initiatives, projects, plans } = readHierarchy(ctx);
  // Initiative, project and hygiene sessions are not rows; only issue sessions count.
  const records = listRecords(ctx).filter((record) => record.issue && ISSUE_ROLES.includes(record.role));

  const issuesOf = (project) => issueNodes(plans.get(project).issues ?? [], records.filter((record) => record.project === project));
  const projectNode = (meta) => node("project", meta.id, meta.name ?? meta.id, PHASE_STATUS[meta.phase] ?? PLANNED, issuesOf(meta.id));
  // Hygiene and "Without a project" look and count like an initiative, but have no id.
  const group = (id, title, children) => node("initiative", id, title, statusOf(children), children);

  const real = projects.filter((meta) => meta.id !== HYGIENE_ID);
  const initiativeIds = new Set(initiatives.map((meta) => meta.id));
  const tree = [
    ...initiatives.map((meta) => group(meta.id, meta.name ?? meta.id, real.filter((project) => project.initiative === meta.id).map(projectNode))),
    ...real.filter((project) => !initiativeIds.has(project.initiative)).map(projectNode),
  ];
  if (plans.has(HYGIENE_ID)) tree.push(group("", "Hygiene", issuesOf(HYGIENE_ID)));

  // Sessions whose project folder does not exist: never hidden, as in flow tree.
  const lost = records.filter((record) => !plans.has(record.project));
  if (lost.length) tree.push(group("", "Without a project", issueNodes([], lost)));
  return tree;
}
