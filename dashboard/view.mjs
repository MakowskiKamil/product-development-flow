// What the page shows, as pure functions: no document, no network, no clock of its own.
// The browser imports this file, and so do the tests.

const DONE = "Done";
const IN_PROGRESS = "In progress";
const STALE_MS = 120_000;

// A row is remembered by kind and id. Hygiene and "Without a project" have no id.
function keyOf(node) {
  return `${node.kind}:${node.id || node.title}`;
}

// A Done row starts folded, an issue only opens while it is In progress.
function startsOpen(node) {
  if (node.status === DONE) return false;
  return node.kind !== "issue" || node.status === IN_PROGRESS;
}

// The visible rows, top to bottom.
// flipped: { <row key>: true (opened by hand) | false (folded by hand) }.
export function rows(tree, { flipped = {}, hideDone = false } = {}) {
  const visible = [];
  function walk(nodes, depth) {
    for (const node of nodes) {
      if (hideDone && node.status === DONE) continue;
      const key = keyOf(node);
      const hasKids = node.children.length > 0;
      const opensByDefault = startsOpen(node);
      const isOpen = hasKids && (flipped[key] ?? opensByDefault);
      // A step's id only repeats its issue's.
      const code = node.kind === "step" ? "" : node.id;
      visible.push({ key, depth, kind: node.kind, title: node.title, code, status: node.status, hasKids, isOpen, opensByDefault });
      if (isOpen) walk(node.children, depth + 1);
    }
  }
  walk(tree, 0);
  return visible;
}

// The new fold state after a tap on a row. WHY what the person chose and not "the other
// way than usual": a project folded by hand stays folded when it turns Done, although
// the usual state changes then. A row put back to its usual state is forgotten.
export function flip(flipped, row) {
  const next = { ...flipped };
  delete next[row.key];
  if (!row.isOpen !== row.opensByDefault) next[row.key] = !row.isOpen;
  return next;
}

// The words in place of the tree, or "" when there are rows to show.
// status: the last answer of /api/status, null before the first one. tree: null while there is none.
export function note(status, tree) {
  if (status?.hosted && !status.hash) return "Waiting for the Mac";
  if (!tree) return "Loading";
  return tree.length ? "" : "Nothing here yet";
}

const two = (number) => String(number).padStart(2, "0");

// "14:32", with the date in front when it was not today.
function clock(at, now) {
  const date = new Date(at);
  const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  const time = `${two(date.getHours())}:${two(date.getMinutes())}`;
  return date.toDateString() === new Date(now).toDateString() ? time : `${day} ${time}`;
}

// The footer: { text, warning }. status is the last answer of /api/status plus receivedAt,
// so the age keeps growing while no answer comes.
export function footer(status, now) {
  if (!status) return { text: "", warning: false };
  const error = status.error ? ` ${status.error}` : "";
  if (status.ageMs === null) return { text: error ? `Not updated yet.${error}` : "", warning: Boolean(error) };
  const age = status.ageMs + (now - status.receivedAt);
  if (age <= STALE_MS) return { text: `Updated ${Math.max(0, Math.floor(age / 1000))} s ago`, warning: false };
  return { text: `Not updated since ${clock(now - age, now)}.${error}`, warning: true };
}
