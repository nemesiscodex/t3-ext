#!/usr/bin/env node
"use strict";

// T3 Code+ and the LaunchAgent run this CLI on T3's own binary as Node. Electron's fs there
// treats every *.asar as a folder, so reading app.asar's raw bytes (the patch route) fails with
// "ENOENT,  not found in …/app.asar". t3ext never reads inside an archive through fs.
process.noAsar = true;

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const agent = require("../src/agent.cjs");
const { readFuses } = require("../src/fuses.cjs");
const launcher = require("../src/launcher.cjs");
const launcherApp = require("../src/launcher-app.cjs");
const patch = require("../src/patch.cjs");

const KNOWN_APPS = ["/Applications/T3 Code (Nightly).app", "/Applications/T3 Code (Beta).app", "/Applications/T3 Code.app"];
const DEFAULT_APP = KNOWN_APPS.find((app) => fs.existsSync(app)) ?? KNOWN_APPS[0];
// Exit status of launch and attach when T3 runs without extensions until it is restarted.
const RESTART_NEEDED = 3;
const USAGE = `Usage:
  t3ext launch [--app <path>] [--env KEY=VALUE]... [--timeout <ms>] [-- <app args>]
      Start T3 Code with extensions, or load them into the running T3 Code. Brings it to the front.
  t3ext attach [--app <path>] [--wait <ms>] [--timeout <ms>]
      Load extensions into the running T3 Code without focusing it. Does nothing if they are
      loaded. --wait first waits up to <ms> for T3 Code to start; if it does not, exits 0.
  t3ext status [--app <path>]
      Show the app version, running pid, whether the host is loaded, the inspect fuse, and
      whether the LaunchAgent and T3 Code+ are installed.
  t3ext install-launcher [--app <path>] [--dest <dir>] [--dry-run]
      Build "T3 Code+.app" in <dir> (default ~/Applications) that runs "t3ext launch".
  t3ext install-agent [--app <path>] [--dry-run]
      Install the LaunchAgent ${agent.LABEL} that runs "t3ext attach --wait" whenever
      T3 Code's Info.plist changes, which is what an auto-update does.
  t3ext uninstall-agent [--dry-run]
      Unload and remove that LaunchAgent.
  t3ext patch [--app <path>]
      For T3 Code builds with the inspect fuse off: allow t3ext to edit the app's app.asar so
      T3 loads extensions itself whenever it starts. Patches now if the fuse is off; launch and
      attach patch again after an update. The original is kept as ${patch.BACKUP_NAME}.
  t3ext unpatch [--app <path>]
      Put the original app.asar back and stop patching this app.

launch and attach exit ${RESTART_NEEDED} when T3 Code has to be restarted to load extensions.
--app defaults to the first installed of: ${KNOWN_APPS.map((app) => `"${app}"`).join(", ")}.`;

function parseArgs(argv) {
  const options = { command: argv[0], app: DEFAULT_APP, env: {}, appArgs: [], timeoutMs: 20_000, waitMs: 0, dest: undefined, dryRun: false };
  const value = (i, flag) => {
    if (argv[i + 1] === undefined) throw new Error(`${flag} needs a value`);
    return argv[i + 1];
  };
  const milliseconds = (i, flag) => {
    const ms = Number(value(i, flag));
    if (!Number.isFinite(ms) || ms <= 0) throw new Error(`${flag} must be a positive number of milliseconds`);
    return ms;
  };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      options.appArgs = argv.slice(i + 1);
      break;
    } else if (arg === "--app") options.app = value(i++, arg);
    else if (arg === "--dest") options.dest = path.resolve(value(i++, arg));
    else if (arg === "--timeout") options.timeoutMs = milliseconds(i++, arg);
    else if (arg === "--wait") options.waitMs = milliseconds(i++, arg);
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--env") {
      const pair = value(i++, arg);
      const eq = pair.indexOf("=");
      if (eq < 1) throw new Error(`--env expects KEY=VALUE, got "${pair}"`);
      options.env[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else throw new Error(`Unexpected argument: ${arg}`);
  }
  options.app = path.resolve(options.app.replace(/\/+$/, ""));
  return options;
}

function requireApp(app) {
  if (!fs.existsSync(path.join(app, "Contents", "Info.plist"))) throw new Error(`${app} is not an app bundle`);
}

const SUCCESS = {
  launch: {
    started: ({ pid, port }, app) => `Started ${app} (pid ${pid}) with the extension host. Inspector 127.0.0.1:${port} closed.`,
    attached: ({ pid, reloaded }, app) => `Loaded the extension host into the running ${app} (pid ${pid}) and reloaded ${reloaded} window(s); brought it to the front. Inspector 127.0.0.1:${launcher.SIGNAL_PORT} closed.`,
    "already-hosted": ({ pid }, app) => `${app} is already running (pid ${pid}) with the extension host; brought it to the front.`,
    "started-patched": ({ pid }, app) => `Started ${app} (pid ${pid}); its patched app.asar loaded the extension host.`,
  },
  attach: {
    attached: ({ pid, reloaded }, app) => `Loaded the extension host into ${app} (pid ${pid}) and reloaded ${reloaded} window(s). Inspector 127.0.0.1:${launcher.SIGNAL_PORT} closed.`,
    "already-hosted": ({ pid }, app) => `${app} (pid ${pid}) already has the extension host; nothing to do.`,
    "not-running": (_result, app, { waitMs }) => (waitMs ? `${app} did not start within ${waitMs} ms; nothing to attach to.` : `${app} is not running; nothing to attach to.`),
  },
};

async function drive(mode, options) {
  const result = await launcher.run({ ...options, mode });
  const stamp = new Date().toISOString();
  if (result.kind === "failed") {
    console.error(`${stamp} ${result.message}`);
    return result.reason === "restart-needed" ? RESTART_NEEDED : 1;
  }
  console.log(`${stamp} ${SUCCESS[mode][result.kind](result, options.app, options)}`);
  return 0;
}

const yesNo = (value) => (value ? "yes" : "no");

function patchStatus(app) {
  const allowed = patch.optedIn(app) ? "allowed" : "not allowed";
  try {
    const state = patch.inspect(app);
    if (!state.patched) return `${allowed}, app.asar is original`;
    const missing = fs.existsSync(state.hostEntry) ? "" : ", which does not exist";
    return `${allowed}, app.asar patched to load ${state.hostEntry}${missing} (original ${state.backup ? "kept" : "MISSING"})`;
  } catch (error) {
    return `${allowed}, unreadable (${error.message})`;
  }
}

function fuseOf(app) {
  return readFuses(app).fuses.EnableNodeCliInspectArguments;
}

const commands = {
  launch: (options) => drive("launch", options),
  attach: (options) => drive("attach", options),
  async status({ app }) {
    requireApp(app);
    const { state, pid } = await launcher.observe(app);
    let fuse;
    try {
      fuse = readFuses(app).fuses.EnableNodeCliInspectArguments;
    } catch (error) {
      fuse = `unreadable (${error.message})`;
    }
    const agentState = agent.state();
    const launcherBundle = path.join(os.homedir(), "Applications", `${launcherApp.NAME}.app`);
    const rows = [
      ["app", app],
      ["version", launcher.plistValue(app, "CFBundleShortVersionString")],
      ["running", pid ? `yes (pid ${pid}${state === "starting" ? ", still starting" : ""})` : "no"],
      ["host loaded", pid ? yesNo(state === "hosted") : "no (not running)"],
      ["inspect fuse", fuse],
      ["patch", patchStatus(app)],
      ["agent installed", `${yesNo(agentState.installed)}${agentState.installed || agentState.loaded ? ` (${agentState.loaded ? "loaded" : "not loaded"} in launchd)` : ""}`],
      ["launcher installed", fs.existsSync(launcherBundle) ? `yes (${launcherBundle})` : "no"],
    ];
    for (const [label, value] of rows) console.log(`${label.padEnd(19)}${value}`);
    return 0;
  },
  async "install-launcher"({ app, dest, dryRun }) {
    requireApp(app);
    const version = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version;
    const planned = launcherApp.plan({ app, destDir: dest, cliPath: __filename, version });
    if (dryRun) {
      console.log(`Would create ${planned.bundle} (ad-hoc signed):`);
      for (const file of planned.files) {
        console.log(`\n== ${file.path}${file.copyFrom ? ` (copied from ${file.copyFrom})` : ""}`);
        if (file.content) process.stdout.write(file.content);
      }
      return 0;
    }
    console.log(`Created ${launcherApp.build(planned)}. Open it instead of T3 Code to load extensions.`);
    return 0;
  },
  async "install-agent"({ app, dryRun }) {
    requireApp(app);
    const planned = agent.plan({ app, cliPath: __filename });
    if (dryRun) {
      console.log(`Would write ${planned.plist}:\n`);
      process.stdout.write(planned.content);
      console.log(`\nThen run:\n${planned.commands.map((command) => `  ${command.join(" ")}`).join("\n")}`);
      return 0;
    }
    agent.install(planned);
    console.log(`Installed ${planned.plist} and loaded it. After T3 Code updates, it reloads the extension host; log ${planned.log}.`);
    return 0;
  },
  async "uninstall-agent"({ dryRun }) {
    const planned = agent.uninstallPlan();
    if (dryRun) {
      console.log(`Would run:\n${planned.commands.map((command) => `  ${command.join(" ")}`).join("\n")}\nThen remove ${planned.plist}.`);
      return 0;
    }
    agent.uninstall(planned);
    console.log(`Unloaded ${agent.LABEL} and removed ${planned.plist}.`);
    return 0;
  },
  async patch({ app }) {
    requireApp(app);
    patch.inspect(app);
    patch.setOptedIn(app, true);
    const fuse = fuseOf(app);
    if (fuse === "on") {
      console.log(
        `Allowed patching ${app}, but left it unchanged: its inspect fuse is on, so launch and attach use the debugger. ` +
          "If an update turns the fuse off, they patch the app then.",
      );
      return 0;
    }
    const { changed } = patch.apply(app, launcher.HOST_ENTRY);
    const original = path.join(app, "Contents", "Resources", patch.BACKUP_NAME);
    console.log(changed ? `Patched ${app}: its app.asar now loads ${launcher.HOST_ENTRY}. The original is ${original}.` : `${app} is already patched to load ${launcher.HOST_ENTRY}.`);
    const { state, pid } = await launcher.observe(app).catch(() => ({}));
    if (pid && state !== "hosted") console.log(`T3 Code (pid ${pid}) is running without extensions. Quit it (⌘Q) and open it again to load them.`);
    else if (!pid) console.log("Extensions load the next time T3 Code starts, from T3 Code+, the Dock or anywhere else.");
    return 0;
  },
  async unpatch({ app }) {
    requireApp(app);
    patch.setOptedIn(app, false);
    const { changed } = patch.restore(app);
    console.log(changed ? `Restored the original app.asar of ${app}. Quit T3 Code and open it again to run it as shipped.` : `${app} was not patched; nothing to restore.`);
    return 0;
  },
};

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  const command = commands[options.command];
  if (!command) {
    console.error(USAGE);
    return options.command === "help" || options.command === "--help" ? 0 : 2;
  }
  try {
    return await command(options);
  } catch (error) {
    console.error(`t3ext ${options.command}: ${error.message}`);
    return 1;
  }
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
