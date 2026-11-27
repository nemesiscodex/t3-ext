"use strict";

// Helpers for driving an isolated clone of the real app over CDP.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { Cdp, targets, waitFor } = require("../src/cdp.cjs");
const { FUSE_NAMES, SENTINEL, frameworkBinary, readFuses } = require("../src/fuses.cjs");

const KNOWN_APPS = ["/Applications/T3 Code (Nightly).app", "/Applications/T3 Code (Beta).app", "/Applications/T3 Code.app"];

// T3EXT_E2E_APP, else the first T3 Code installed.
function sourceApp() {
  return process.env.T3EXT_E2E_APP ?? KNOWN_APPS.find((app) => fs.existsSync(app)) ?? KNOWN_APPS[0];
}

function cloneApp(sourceApp, dir) {
  const clone = path.join(dir, path.basename(sourceApp));
  execFileSync("cp", ["-c", "-R", sourceApp, clone]);
  return clone;
}

// The debugger route needs the inspect fuse on, the patch route tests it off. When the source app
// ships it the other way, flip it in the clone and sign the clone again ad hoc: the edited
// framework would not load under T3's signature. The ad hoc signature drops T3's entitlements,
// which the tests do not use (they run with --use-mock-keychain). Returns true when it changed.
function setInspectFuse(clone, wanted) {
  if (readFuses(clone).fuses.EnableNodeCliInspectArguments === wanted) return false;
  const file = frameworkBinary(clone);
  const bytes = fs.readFileSync(file);
  const index = 2 + FUSE_NAMES.indexOf("EnableNodeCliInspectArguments");
  for (let at = bytes.indexOf(SENTINEL); at !== -1; at = bytes.indexOf(SENTINEL, at + 1)) bytes[at + SENTINEL.length + index] = wanted === "on" ? 0x31 : 0x30;
  fs.writeFileSync(file, bytes);
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", clone], { stdio: "pipe" });
  return true;
}

const enableInspectFuse = (clone) => setInspectFuse(clone, "on");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// Every process whose executable lives under `dir`: the clone, its helpers, its backend
// (which runs in its own process group), and the launcher running on the clone's binary.
function processesUnder(dir) {
  const root = fs.realpathSync(dir);
  return execFileSync("ps", ["-axww", "-o", "pid=,comm="], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(.*)$/))
    .filter(Boolean)
    .filter(([, , comm]) => comm.replace(/^\/private/, "").startsWith(root.replace(/^\/private/, "")))
    .map(([, pid]) => Number(pid));
}

async function killUnder(dir) {
  const signal = (pids, sig) => pids.forEach((pid) => {
    try {
      process.kill(pid, sig);
    } catch {}
  });
  signal(processesUnder(dir), "SIGTERM");
  await waitFor("processes to exit", () => processesUnder(dir).length === 0, { timeoutMs: 8000 }).catch(() => {});
  signal(processesUnder(dir), "SIGKILL");
  return processesUnder(dir);
}

async function appPage(port, timeoutMs = 60_000) {
  const target = await waitFor(
    "a t3code:// page",
    async () => (await targets(port)).find((t) => t.type === "page" && t.url.startsWith("t3code://")),
    { timeoutMs },
  );
  return Cdp.connect(target.webSocketDebuggerUrl);
}

async function screenshot(page, file) {
  const { data } = await page.send("Page.captureScreenshot", { format: "png" });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(data, "base64"));
}

module.exports = { sourceApp, cloneApp, enableInspectFuse, setInspectFuse, freePort, processesUnder, killUnder, appPage, screenshot, targets, waitFor, Cdp };
