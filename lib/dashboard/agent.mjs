// The LaunchAgent that keeps `flow dashboard` running: `flow dashboard plist` renders it,
// `flow dashboard install` prints the lines that install it. Both print, neither installs:
// launchd changes are the owner's. The same pattern as the load log's (lib/load.mjs).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { render } from "../cards.mjs";
import { fail } from "../fail.mjs";
import { onPath, quote, refuseWorktreeCheckout, xmlEscape } from "../launchd.mjs";
import { DEFAULT_PORT } from "./server.mjs";

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const LABEL = "com.product-dev-flow.dashboard";

// launchd passes on nothing of this shell's environment, so what decides which state dir
// and which settings file the server reads goes into the plist.
function environmentXml() {
  const set = ["FLOW_STATE", "FLOW_DASHBOARD_CONFIG"].filter((key) => process.env[key]);
  for (const key of set) {
    if (!path.isAbsolute(process.env[key])) fail(`${key} is ${JSON.stringify(process.env[key])}, a relative path; launchd would look for it in another directory`, "export an absolute path");
  }
  // A comment and not an empty string: render() shows an empty value as a dash.
  if (!set.length) return "<!-- Neither FLOW_STATE nor FLOW_DASHBOARD_CONFIG was set when this was rendered: the default paths. -->";
  return ["<key>EnvironmentVariables</key>", "  <dict>", ...set.map((key) => `    <key>${key}</key><string>${xmlEscape(process.env[key])}</string>`), "  </dict>"].join("\n");
}

// PATH's node first: process.execPath can be a versioned path that an upgrade deletes.
function nodePath() {
  return onPath("node") ?? process.execPath;
}

// The words after `flow dashboard <word>` that repeat the owner's --port.
function portWords(port) {
  return port === undefined ? "" : ` --port ${port}`;
}

// The rendered plist. port: undefined for the default one.
// word: the command the owner ran, for the refusal's fix line.
export function plist({ port, word = "plist" } = {}) {
  refuseWorktreeCheckout(REPO, (main) => `node ${quote(path.join(main, "bin", "flow.mjs"))} dashboard ${word}${portWords(port)}   (from the main checkout ${main})`);
  // Port 0 means "any free port": another one after each restart.
  if (port === 0) fail("--port 0 is a different port at every start", "name a fixed port, e.g. --port 4681");
  const options = ["--restart-on-update", ...(port === undefined ? [] : ["--port", port])];
  const name = `${LABEL}.plist.template`;
  const text = render(
    fs.readFileSync(path.join(REPO, "templates", name), "utf8"),
    {
      node: xmlEscape(nodePath()),
      repo: xmlEscape(fs.realpathSync(REPO)),
      home: xmlEscape(os.homedir()),
      options: options.map((option) => `<string>${option}</string>`).join("\n    "),
      environment: environmentXml(),
    },
    `templates/${name}`,
  );
  if (!onPath("node")) process.stderr.write(`node is not on PATH; the plist uses ${process.execPath}, which a node upgrade may delete\n`);
  return text;
}

// The lines the owner runs.
export function install({ port } = {}) {
  plist({ port, word: "install" }); // refuses here, not in the owner's terminal
  const home = os.homedir();
  const target = path.join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
  const domain = `gui/${process.getuid()}`;
  const flow = path.join(fs.realpathSync(REPO), "bin", "flow.mjs");
  const address = `127.0.0.1:${port ?? DEFAULT_PORT}`;
  return [
    "Nothing was installed; run these yourself.",
    "",
    // Prose up here, not comments between the commands: those lines get pasted.
    "Already installed? Run the turn-off lines below first.",
    "Is flow dashboard running in a terminal? Stop it first: it holds the port.",
    "",
    "Install the dashboard (writes the plist, starts the server and keeps it running):",
    "",
    `${quote(nodePath())} ${quote(flow)} dashboard plist${portWords(port)} > ${quote(target)}`,
    `launchctl enable ${domain}/${LABEL}`,
    `launchctl bootstrap ${domain} ${quote(target)}`,
    "",
    "Check it runs (the server answers ok; then state and last exit code; then its log):",
    "",
    // The retries cover the moment between the bootstrap and the server listening.
    `curl -fsS --retry 5 --retry-connrefused http://${address}/healthz`,
    `launchctl print ${domain}/${LABEL}`,
    `tail -n 20 ${quote(path.join(home, "Library", "Logs", "flow-dashboard.log"))}`,
    "",
    "Turn the dashboard off again:",
    "",
    `launchctl bootout ${domain}/${LABEL}`,
    // WHY disable: its plist stays in LaunchAgents, and launchd would load it again at
    // the next login.
    `launchctl disable ${domain}/${LABEL}`,
  ].join("\n");
}
