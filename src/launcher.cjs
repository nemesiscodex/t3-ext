"use strict";

// Drives one T3 Code instance to "running with the extension host". The instance is in one of
// four states, read fresh before every step:
//   stopped   no process for this bundle path
//   starting  a process, but it has not finished launching (LaunchServices "ready" flag unset)
//   bare      running without the host
//   hosted    running, and the host answers on its presence socket
// launch: stopped -> start with --inspect-brk; bare -> attach over SIGUSR1; then bring T3 forward.
// attach: the same, except it never starts or activates T3.
// With the inspect fuse off, an app opted in to the patch route (src/patch.cjs) is patched
// first and then loads the host itself whenever it starts: launch just opens it. A T3 that is
// already running without the host has to be restarted; nothing can load the host into it.

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { Cdp, targets, waitFor } = require("./cdp.cjs");
const { readFuses } = require("./fuses.cjs");
const patch = require("./patch.cjs");
const { hostAnswers, userTempDir } = require("../host/presence.cjs");

const HOST_ENTRY = path.join(__dirname, "..", "host", "index.cjs");
// SIGUSR1 makes Node open its inspector on the default port; there is no way to pick another.
const SIGNAL_PORT = 9229;
const INSPECTOR_OPEN_MS = 5000;

function plistValue(app, key) {
  return execFileSync("plutil", ["-extract", key, "raw", path.join(app, "Contents", "Info.plist")], { encoding: "utf8" }).trim();
}

// The GUI instance LaunchServices knows for exactly this bundle path, if any.
function instance(app) {
  const wanted = fs.realpathSync(app);
  const asns = execFileSync("lsappinfo", ["find", `bundleid=${plistValue(app, "CFBundleIdentifier")}`], { encoding: "utf8" }).match(/ASN:[^:\s]+:/g) ?? [];
  for (const asn of asns) {
    const info = execFileSync("lsappinfo", ["info", "-only", "pid", "-only", "bundlepath", "-only", "LSApplicationHasSignalledItIsReady", asn], { encoding: "utf8" });
    const pid = Number(info.match(/"pid"=(\d+)/)?.[1]);
    const bundlePath = info.match(/"LSBundlePath"="(.*)"/)?.[1];
    if (pid && bundlePath && fs.existsSync(bundlePath) && fs.realpathSync(bundlePath) === wanted) {
      return { pid, ready: /"LSApplicationHasSignalledItIsReady"=true/.test(info) };
    }
  }
  return null;
}

function runningPid(app, find = instance) {
  return find(app)?.pid ?? null;
}

// `find` is the LaunchServices lookup; tests pass their own for a process LaunchServices never sees.
async function observe(app, find = instance) {
  const running = find(app);
  if (!running) return { state: "stopped" };
  if (await hostAnswers(running.pid)) return { state: "hosted", pid: running.pid };
  return { state: running.ready ? "bare" : "starting", pid: running.pid };
}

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

function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

function portOwner(port) {
  try {
    const fields = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"], { encoding: "utf8" });
    const pid = fields.match(/^p(\d+)$/m)?.[1];
    const command = fields.match(/^c(.*)$/m)?.[1];
    return pid ? ` by ${command} (pid ${pid})` : "";
  } catch {
    return "";
  }
}

function accepts(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

const inspectorClosed = (port) =>
  waitFor("the inspector to close", async () => !(await accepts(port)), { timeoutMs: 5000, intervalMs: 250 }).then(
    () => true,
    () => false,
  );

// `open` would otherwise leak ELECTRON_RUN_AS_NODE when the launcher itself runs on T3's binary.
function openEnv() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function openApp(app, { env = {}, appArgs = [] } = {}) {
  const envFlags = Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
  execFileSync("open", ["-a", app, ...envFlags, ...(appArgs.length ? ["--args", ...appArgs] : [])], { env: openEnv() });
}

// Loads the host and schedules the inspector to close. Works paused at T3's first line (the
// module's own `require`) and in a running process (the console's `require`, which
// Runtime.evaluate provides with includeCommandLineAPI). With `pid`, it refuses to touch any
// other process that happens to own the inspector port, and leaves that inspector open.
function hostExpression(hostEntry, pid) {
  return `(() => {
    const load = require;
    ${pid ? `if (process.pid !== ${pid}) return { error: "the inspector on this port belongs to pid " + process.pid + ", not " + ${pid} };` : ""}
    try { return { value: load(${JSON.stringify(hostEntry)}).start() }; }
    catch (error) { return { error: String((error && error.stack) || error) }; }
    finally { setImmediate(() => load("node:inspector").close()); }
  })()`;
}

function evaluated({ result, exceptionDetails }) {
  if (exceptionDetails) return { error: exceptionDetails.exception?.description ?? exceptionDetails.text };
  return result.value ?? { error: "the evaluation returned nothing" };
}

const failed = (reason, pid, message) => ({ kind: "failed", reason, pid, message });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// For when the host expression never ran: ask the process to close its inspector anyway, so the
// port does not stay open, and let a process paused by --inspect-brk continue.
async function closeInspector(cdp, { resume = false } = {}) {
  const close = { expression: 'setImmediate(() => require("node:inspector").close()), 0', includeCommandLineAPI: true };
  await cdp.send("Runtime.evaluate", close, { timeoutMs: 2000 }).catch(() => {});
  if (resume) await cdp.send("Debugger.resume", {}, { timeoutMs: 2000 }).catch(() => {});
}

async function startWithHost({ app, env, appArgs, timeoutMs, hostEntry, find }) {
  const port = await freePort();
  openApp(app, { env, appArgs: [`--inspect-brk=127.0.0.1:${port}`, ...appArgs] });

  let target;
  try {
    target = await waitFor("T3's inspector", async () => (await targets(port))[0], { timeoutMs });
  } catch (error) {
    return failed(
      "no-inspector",
      runningPid(app, find),
      `${app} did not open its inspector on 127.0.0.1:${port} (${error.message}). Extensions were not loaded. ` +
        "If T3 Code is open but blank, it is waiting for a debugger: quit it and launch again.",
    );
  }

  let outcome;
  let cdp;
  try {
    cdp = await Cdp.connect(target.webSocketDebuggerUrl, { timeoutMs });
    await cdp.send("Debugger.enable");
    await cdp.send("Runtime.runIfWaitingForDebugger");
    const paused = await cdp.event("Debugger.paused", timeoutMs);
    outcome = evaluated(
      await cdp.send("Debugger.evaluateOnCallFrame", { callFrameId: paused.callFrames[0].callFrameId, expression: hostExpression(hostEntry), returnByValue: true }),
    );
  } catch (error) {
    outcome = { error: error.message };
    if (cdp) await closeInspector(cdp);
  } finally {
    await cdp?.send("Debugger.resume", {}, { timeoutMs: 2000 }).catch(() => {});
    cdp?.close();
  }
  const pid = runningPid(app, find);
  if (outcome.error) return failed("inject-failed", pid, `${app} (pid ${pid}) continues without extensions; loading the host failed: ${outcome.error}`);
  if (!(await inspectorClosed(port))) return failed("inspector-open", pid, `Started ${app} (pid ${pid}) with the extension host, but its inspector on 127.0.0.1:${port} is still open.`);
  return { kind: "started", pid, port };
}

async function attachHost({ app, hostEntry, timeoutMs }, pid) {
  if (!(await portFree(SIGNAL_PORT))) {
    return failed(
      "port-busy",
      pid,
      `Port ${SIGNAL_PORT} on 127.0.0.1 is in use${portOwner(SIGNAL_PORT)}. A running T3 opens its inspector on that port only, ` +
        `so the extension host was not loaded. ${app} (pid ${pid}) keeps running. Free the port and try again.`,
    );
  }
  try {
    process.kill(pid, "SIGUSR1");
  } catch (error) {
    if (error.code === "ESRCH") return null;
    throw error;
  }
  let target;
  try {
    target = await waitFor("the inspector", async () => (await targets(SIGNAL_PORT))[0], { timeoutMs: INSPECTOR_OPEN_MS, intervalMs: 100 });
  } catch {
    return failed(
      "no-inspector",
      pid,
      `${app} (pid ${pid}) did not open its inspector on 127.0.0.1:${SIGNAL_PORT} within ${INSPECTOR_OPEN_MS / 1000} s of SIGUSR1. ` +
        "The extension host was not loaded; T3 keeps running.",
    );
  }

  let outcome;
  let cdp;
  try {
    cdp = await Cdp.connect(target.webSocketDebuggerUrl, { timeoutMs });
    outcome = evaluated(
      await cdp.send("Runtime.evaluate", { expression: hostExpression(hostEntry, pid), includeCommandLineAPI: true, returnByValue: true }),
    );
  } catch (error) {
    outcome = { error: error.message };
    if (cdp) await closeInspector(cdp);
  } finally {
    cdp?.close();
  }
  const closed = await inspectorClosed(SIGNAL_PORT);
  const stillOpen = closed ? "" : ` Its inspector on 127.0.0.1:${SIGNAL_PORT} is still open.`;
  if (outcome.error) return failed("inject-failed", pid, `Loading the extension host into ${app} (pid ${pid}) failed; T3 keeps running without it: ${outcome.error}.${stillOpen}`);
  if (!closed) return failed("inspector-open", pid, `Loaded the extension host into ${app} (pid ${pid}), but its inspector on 127.0.0.1:${SIGNAL_PORT} is still open.`);
  // The host was already running but its presence socket did not answer in time.
  if (!outcome.value.started) return { kind: "already-hosted", pid };
  return { kind: "attached", pid, reloaded: outcome.value.reloaded };
}

async function untilReady({ app, timeoutMs, find }, pid) {
  try {
    await waitFor(
      "T3 to finish starting",
      () => {
        const now = find(app);
        return now?.pid !== pid || now.ready;
      },
      { timeoutMs, intervalMs: 250 },
    );
    return null;
  } catch {
    return failed(
      "not-ready",
      pid,
      `${app} (pid ${pid}) has not finished starting after ${timeoutMs} ms. If it shows no window, it is waiting for a debugger: quit it and launch again.`,
    );
  }
}

// The patched app loads the host as it starts, so launch only opens it and waits for the host.
async function startPatched({ app, env, appArgs, timeoutMs, find }) {
  openApp(app, { env, appArgs });
  try {
    const pid = await waitFor(
      "the patched T3 to load the host",
      async () => {
        const observed = await observe(app, find);
        return observed.state === "hosted" && observed.pid;
      },
      { timeoutMs, intervalMs: 250 },
    );
    return { kind: "started-patched", pid };
  } catch {
    const pid = runningPid(app, find);
    return failed(
      "host-failed",
      pid,
      `Opened ${app}${pid ? ` (pid ${pid})` : ""} from its patched app.asar, but the extension host did not answer within ${timeoutMs} ms. ` +
        "T3 logs why to its console; check that this checkout is still where the patch points (t3ext status).",
    );
  }
}

// When the process started, from its elapsed time in ps ("[[dd-]hh:]mm:ss"); null when it is gone.
function startedAtMs(pid) {
  let elapsed;
  try {
    elapsed = execFileSync("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
  const units = [1, 60, 3600, 86400];
  const seconds = elapsed.split(/[-:]/).reverse().reduce((total, part, i) => total + Number(part) * units[i], 0);
  return Date.now() - seconds * 1000;
}

// Running and ready, without the host. The host answers moments after a patched T3 starts, so
// give it a few seconds; after that, tell a T3 that started before the patch from a host that
// failed to start.
async function bareWhilePatched({ app }, { pid }) {
  const answered = await waitFor("the host", () => hostAnswers(pid), { timeoutMs: 3000, intervalMs: 250 }).then(
    () => true,
    () => false,
  );
  if (answered) return null;
  const started = startedAtMs(pid);
  const patchedAt = fs.statSync(patch.files(app).archive).mtimeMs;
  // ps counts whole seconds, so `started` can read up to a second late; in doubt, ask for a restart.
  if (started !== null && started - 1000 < patchedAt) {
    return failed(
      "restart-needed",
      pid,
      `${app} (pid ${pid}) started before its app.asar was patched, so it runs without extensions. Quit T3 Code (⌘Q) and open it again: from then on it loads them itself.`,
    );
  }
  return failed("host-failed", pid, `${app} (pid ${pid}) started from its patched app.asar, but the extension host is not running. T3 logs why to its console; check that this checkout is still where the patch points (t3ext status).`);
}

const PATCHED_STEPS = {
  launch: {
    stopped: (context) => startPatched(context),
    starting: (context, { pid }) => untilReady(context, pid),
    bare: (context, observed) => bareWhilePatched(context, observed),
    hosted: (_context, { pid }) => ({ kind: "already-hosted", pid }),
  },
  attach: {
    stopped: () => ({ kind: "not-running" }),
    starting: (context, { pid }) => untilReady(context, pid),
    bare: (context, observed) => bareWhilePatched(context, observed),
    hosted: (_context, { pid }) => ({ kind: "already-hosted", pid }),
  },
};

// Patches the app if it is not patched for this host yet (a T3 update replaces the archive).
// When it cannot, launch still opens T3, without extensions.
function ensurePatched({ app, env, appArgs, hostEntry, find }, mode) {
  try {
    patch.apply(app, hostEntry);
    return null;
  } catch (error) {
    if (mode === "launch" && !runningPid(app, find)) openApp(app, { env, appArgs });
    return failed("patch-failed", runningPid(app, find), `Extensions were not loaded: patching ${app} failed. ${error.message}`);
  }
}

// Each handler returns a final result, or null to observe the instance again.
const STEPS = {
  launch: {
    stopped: (context) => startWithHost(context),
    starting: (context, { pid }) => untilReady(context, pid),
    bare: (context, { pid }) => attachHost(context, pid),
    hosted: (_context, { pid }) => ({ kind: "already-hosted", pid }),
  },
  attach: {
    stopped: () => ({ kind: "not-running" }),
    starting: (context, { pid }) => untilReady(context, pid),
    bare: (context, { pid }) => attachHost(context, pid),
    hosted: (_context, { pid }) => ({ kind: "already-hosted", pid }),
  },
};

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function lockHolder(file) {
  try {
    return Number(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// Two waiters can both find the same dead holder. Moving the lock aside first means only the one
// that moved the dead holder's file deletes it; a live lock moved aside by mistake goes back.
function removeIfStillHeldBy(lock, holder) {
  const aside = `${lock}.stale.${process.pid}`;
  try {
    fs.renameSync(lock, aside);
  } catch {
    return;
  }
  if (lockHolder(aside) !== holder) {
    try {
      fs.linkSync(aside, lock);
    } catch {}
  }
  fs.rmSync(aside, { force: true });
}

// One launch or attach per app at a time. Otherwise two launchers both see "stopped" (or "bare"),
// and the second waits for an inspector that never opens. The lock file holds the owner's pid;
// it is linked into place whole, so a reader never sees it half written.
async function acquireLaunchLock(app, timeoutMs) {
  const id = crypto.createHash("sha256").update(fs.realpathSync(app)).digest("hex").slice(0, 16);
  const lock = path.join(userTempDir(), `t3ext-launch-${id}.lock`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tmp = `${lock}.${process.pid}`;
    fs.writeFileSync(tmp, String(process.pid));
    try {
      fs.linkSync(tmp, lock);
      return () => {
        if (lockHolder(lock) === process.pid) fs.rmSync(lock, { force: true });
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    const holder = lockHolder(lock);
    if (holder === null) continue;
    if (!isAlive(holder)) {
      removeIfStillHeldBy(lock, holder);
      continue;
    }
    if (Date.now() > deadline) throw new Error(`Another launch of ${app} (pid ${holder}) is still running; lock ${lock}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function runLocked({ app, mode, timeoutMs, env, appArgs, hostEntry, find }) {
  if (!fs.existsSync(path.join(app, "Contents", "Info.plist"))) throw new Error(`${app} is not an app bundle`);
  const release = await acquireLaunchLock(app, timeoutMs * 3);
  try {
    // Read right before acting: a T3 that started during --wait may be a new build with the fuse off.
    const inspectFuse = readFuses(app).fuses.EnableNodeCliInspectArguments;
    const context = { app, env, appArgs, timeoutMs, hostEntry, find };
    let steps = STEPS[mode];
    if (inspectFuse !== "on") {
      if (!patch.optedIn(app)) {
        if (mode === "launch") openApp(app, { env, appArgs });
        return failed(
          "fuse-off",
          runningPid(app, find),
          `${app} has its EnableNodeCliInspectArguments Electron fuse ${inspectFuse}, so neither --inspect-brk nor SIGUSR1 can open its inspector. ` +
            `T3 runs normally without extensions. To load them by editing the app instead, run: t3ext patch --app "${app}"`,
        );
      }
      const notPatched = ensurePatched(context, mode);
      if (notPatched) return notPatched;
      steps = PATCHED_STEPS[mode];
    }
    for (;;) {
      const observed = await observe(app, find);
      const result = await steps[observed.state](context, observed);
      if (result) return result;
    }
  } finally {
    release();
  }
}

// Result: { kind: "started", pid, port } | { kind: "attached", pid, reloaded }
//       | { kind: "started-patched", pid } | { kind: "already-hosted", pid } | { kind: "not-running" }
//       | { kind: "failed", reason, pid, message }
// reason: fuse-off | port-busy | no-inspector | inject-failed | inspector-open | not-ready
//       | patch-failed | restart-needed | host-failed
// With waitMs, attach keeps going until that deadline: T3 not running yet, T3 quitting and
// starting again (an update relaunches it), and errors (patching included) from a bundle that an
// update is swapping.
async function run({ app, mode, waitMs = 0, timeoutMs = 20_000, env = {}, appArgs = [], hostEntry = HOST_ENTRY, find = instance }) {
  const deadline = Date.now() + waitMs;
  try {
    for (;;) {
      try {
        // Waiting for T3 to appear holds no lock, so a T3 Code+ launch meanwhile is never blocked.
        if (waitMs > 0) await waitFor("T3 to start", () => runningPid(app, find), { timeoutMs: Math.max(1, deadline - Date.now()), intervalMs: 500 }).catch(() => {});
        const result = await runLocked({ app, mode, timeoutMs, env, appArgs, hostEntry, find });
        // A patch can fail while an update is still swapping the bundle; try again until the deadline.
        const retry = result.kind === "not-running" || result.reason === "patch-failed";
        if (!retry || Date.now() >= deadline) return result;
        if (result.reason === "patch-failed") await sleep(1000);
      } catch (error) {
        if (Date.now() >= deadline) throw error;
        await sleep(1000);
      }
    }
  } finally {
    if (mode === "launch") {
      try {
        if (runningPid(app, find)) openApp(app);
      } catch {}
    }
  }
}

module.exports = { run, observe, runningPid, plistValue, acquireLaunchLock, removeIfStillHeldBy, HOST_ENTRY, SIGNAL_PORT };
