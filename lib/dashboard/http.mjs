// What the dashboard's routes, its sign-in and its push have in common: answering,
// counting requests per address, comparing secrets, naming a failed fetch.

import { timingSafeEqual } from "node:crypto";

export const HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
export const TEXT = "text/plain; charset=utf-8";
export const HTML = "text/html; charset=utf-8";
export const JSON_TYPE = "application/json; charset=utf-8";

export function send(response, status, type, body, extra = {}) {
  response.writeHead(status, { ...HEADERS, "Content-Type": type, ...extra });
  response.end(body);
}

export function sendJson(response, status, value) {
  send(response, status, JSON_TYPE, JSON.stringify(value));
}

const WINDOW_MS = 60_000;
const MAX_ADDRESSES = 10_000;

// Counts per address and minute. hit() counts one more and returns true when that is
// over max.
export function createLimiter({ max, now = Date.now }) {
  const counts = new Map(); // address -> { from, count }
  return {
    hit(address) {
      const at = now();
      let entry = counts.get(address);
      if (!entry || at - entry.from >= WINDOW_MS) {
        // Anyone can make up addresses (see addressOf): the table must not grow without end.
        if (counts.size >= MAX_ADDRESSES) counts.clear();
        entry = { from: at, count: 0 };
        counts.set(address, entry);
      }
      entry.count += 1;
      return entry.count > max;
    },
  };
}

// Behind a host's proxy every socket comes from the proxy, which names the real caller
// in this header. A caller can also write the header, so this is good enough to slow
// someone down and never a proof of who it is. Cut short: it is kept in a table.
export function addressOf(request) {
  const forwarded = String(request.headers["x-forwarded-for"] ?? "").split(",", 1)[0].trim();
  return (forwarded || request.socket.remoteAddress || "unknown").slice(0, 64);
}

// Compares without telling, by the time it takes, how much of a guess was right.
export function sameSecret(a, b) {
  const [left, right] = [Buffer.from(String(a)), Buffer.from(String(b))];
  return left.length === right.length && timingSafeEqual(left, right);
}

// Why a fetch gave no answer, in a word. Never error.message: for a header that cannot
// be sent it quotes the header, and that is where the tokens are.
export function fetchFailure(error) {
  if (error?.name === "TimeoutError") return "no answer in time";
  return String(error?.cause?.code ?? error?.name ?? "unknown error");
}
