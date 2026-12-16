// Helpers for rendering a LaunchAgent plist and printing the lines that install it,
// shared by the keeper (keeper/flow-keeper.mjs) and the load sampler (lib/load.mjs).
// WHY here: the keeper cannot export them, its module runs the keeper on import.
// Nothing here loads, edits or unloads a LaunchAgent; that is the owner's to run.

import fs from "node:fs";
import path from "node:path";
import { FlowError } from "./fail.mjs";

export function onPath(name) {
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

export function absoluteBin(value, name) {
  const found = path.isAbsolute(value) ? value : onPath(value);
  if (!found) throw new FlowError(`${name} not found on PATH`, `run this from a terminal where \`${name}\` works`);
  return found;
}

export const xmlEscape = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

// The plist points launchd at this checkout's script. A session worktree is removed
// once its session is archived, so only the main checkout may be rendered in.
// fix: a function that gets the main checkout's path and returns the caller's fix line.
export function refuseWorktreeCheckout(repo, fix) {
  const real = fs.realpathSync(repo);
  const marker = `${path.sep}.claude${path.sep}worktrees${path.sep}`;
  const at = real.indexOf(marker);
  if (at === -1) return;
  throw new FlowError(`${real} is a session worktree; a LaunchAgent rendered from it breaks when the worktree is removed`, fix(real.slice(0, at)));
}
