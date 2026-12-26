// The page: asks the server every 5 s, draws the rows view.mjs works out, and remembers
// what is folded. Every value goes into the document as text, never as markup: titles
// are written by sessions.

import { flip, footer, note, rows } from "./view.mjs";

const POLL_MS = 5_000;
const ANSWER_MS = 10_000;
const STORE_KEY = "flow-dashboard";
const SCROLL_KEY = "flow-dashboard-scroll";

const $ = (id) => document.getElementById(id);
const list = $("rows");

let status = null;
let tree = null;
let treeHash = null;
let shown = []; // the rows on screen
let asking = false;
let { flipped, hideDone } = loadChoices();

// --- what the browser remembers ---------------------------------------------------------

// Storage can be switched off or hold something else: then the page starts fresh.
function loadChoices() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(STORE_KEY));
  } catch {
    // start fresh
  }
  return { flipped: { ...saved?.flipped }, hideDone: saved?.hideDone === true };
}

function saveChoices() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ flipped, hideDone }));
  } catch {
    // the choice still holds until the page is closed
  }
}

// WHY by hand: on a reload the browser restores the scroll position before the tree has
// arrived, on a page that is still too short for it.
history.scrollRestoration = "manual";
addEventListener("pagehide", () => {
  try {
    sessionStorage.setItem(SCROLL_KEY, String(scrollY));
  } catch {
    // the page then opens at the top
  }
});

function restoreScroll() {
  try {
    scrollTo(0, Number(sessionStorage.getItem(SCROLL_KEY)) || 0);
  } catch {
    // stay at the top
  }
}

// --- drawing ----------------------------------------------------------------------------

function drawRow(row) {
  const item = $(row.hasKids ? "row" : "leaf").content.firstElementChild.cloneNode(true);
  item.dataset.depth = row.depth;
  item.dataset.kind = row.kind;
  item.dataset.status = row.status;
  const mark = item.querySelector(".mark");
  mark.setAttribute("aria-label", row.status);
  mark.querySelector("use").setAttribute("href", `#mark-${row.status.toLowerCase().replace(" ", "-")}`);
  item.querySelector(".title").textContent = row.title;
  item.querySelector(".code").textContent = row.code;
  item.querySelector(".word").textContent = row.status;
  if (row.hasKids) {
    const button = item.querySelector("button");
    button.dataset.key = row.key;
    button.setAttribute("aria-expanded", String(row.isOpen));
  }
  return item;
}

function draw() {
  const words = note(status, tree);
  shown = words ? [] : rows(tree, { flipped, hideDone });
  $("note").textContent = words;
  $("note").hidden = !words;

  const focused = document.activeElement?.dataset.key; // the rows are replaced, the focus must not be lost
  list.replaceChildren(...shown.map(drawRow));
  list.hidden = shown.length === 0;
  if (focused) [...list.querySelectorAll("button")].find((button) => button.dataset.key === focused)?.focus({ preventScroll: true });
}

function drawFooter() {
  const { text, warning } = footer(status, Date.now());
  $("footer").textContent = text;
  $("footer").classList.toggle("warning", warning);
}

// --- asking the server ------------------------------------------------------------------

async function ask(route) {
  const response = await fetch(route, { signal: AbortSignal.timeout(ANSWER_MS) });
  // Signed out meanwhile: the server sends a reload to the sign-in page, which does not
  // load this file, so this happens once.
  if (response.status === 401) location.reload();
  if (!response.ok) throw new Error(`${route}: ${response.status}`);
  return response.json();
}

async function refresh() {
  if (asking || document.visibilityState !== "visible") return;
  asking = true;
  try {
    const answer = { ...(await ask("/api/status")), receivedAt: Date.now() };
    const before = note(status, tree);
    if (answer.hash && answer.hash !== treeHash) {
      const first = tree === null;
      const snapshot = await ask("/api/tree");
      ({ tree, hash: treeHash } = snapshot);
      status = answer;
      draw();
      if (first) restoreScroll();
    } else {
      status = answer;
      if (note(status, tree) !== before) draw();
    }
  } catch {
    // No answer: the last status stays, so the footer's age grows into its warning.
  } finally {
    asking = false;
  }
  drawFooter();
}

list.addEventListener("click", (event) => {
  const key = event.target.closest("button")?.dataset.key;
  const row = shown.find((candidate) => candidate.key === key);
  if (!row) return;
  flipped = flip(flipped, row);
  saveChoices();
  draw();
});

$("hide-done").checked = hideDone;
$("hide-done").addEventListener("change", (event) => {
  hideDone = event.target.checked;
  saveChoices();
  draw();
});

document.addEventListener("visibilitychange", refresh);
setInterval(refresh, POLL_MS);
setInterval(drawFooter, 1_000);
refresh();
