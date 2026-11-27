"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const asar = require("../src/asar.cjs");
const { SENTINEL, frameworkBinary } = require("../src/fuses.cjs");
const patch = require("../src/patch.cjs");

const CLI = path.join(__dirname, "..", "bin", "t3ext.cjs");
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
const runWithHome = (home, ...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, HOME: home } });

function fixtureApp(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3ext-cli-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "Fixture's App.app");
  fs.mkdirSync(path.join(app, "Contents", "Resources"), { recursive: true });
  fs.writeFileSync(
    path.join(app, "Contents", "Info.plist"),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIconFile</key><string>icon.icns</string><key>CFBundleExecutable</key><string>Fixture</string></dict></plist>',
  );
  fs.writeFileSync(path.join(app, "Contents", "Resources", "icon.icns"), "icns");
  return { root, app };
}

test("install-launcher --dry-run prints the bundle without writing it", (t) => {
  const { root, app } = fixtureApp(t);
  const result = run("install-launcher", "--dry-run", "--app", app, "--dest", root);
  assert.equal(result.status, 0, result.stderr);
  const bundle = path.join(root, "T3 Code+.app");
  assert.match(result.stdout, new RegExp(`Would create ${bundle.replace(/[.+]/g, "\\$&")}`));
  assert.match(result.stdout, /copied from .*icon\.icns/);
  assert.match(result.stdout, /ELECTRON_RUN_AS_NODE=1 "\$NODE" "\$CLI" launch --app "\$APP"/);
  assert.equal(fs.existsSync(bundle), false, "dry run writes nothing");
});

test("install-launcher builds a valid ad-hoc signed app that quotes odd paths", (t) => {
  const { root, app } = fixtureApp(t);
  const result = run("install-launcher", "--app", app, "--dest", root);
  assert.equal(result.status, 0, result.stderr);
  const bundle = path.join(root, "T3 Code+.app");
  execFileSync("codesign", ["--verify", "--strict", bundle]);
  const info = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", path.join(bundle, "Contents", "Info.plist")], { encoding: "utf8" }));
  assert.equal(info.CFBundleExecutable, "t3code-plus");
  assert.equal(info.CFBundleIconFile, "icon.icns");
  assert.equal(info.LSUIElement, true);
  const script = path.join(bundle, "Contents", "MacOS", "t3code-plus");
  assert.ok(fs.statSync(script).mode & 0o111, "launcher script is executable");
  execFileSync("sh", ["-n", script]);
  const resolved = execFileSync("sh", ["-c", `eval "$(sed -n '/^DEFAULT_APP=/,/^APP=/p' "$1")"; printf %s "$APP"`, "sh", script], { encoding: "utf8" });
  assert.equal(resolved, app, "baked app path survives shell quoting");
  assert.equal(fs.readFileSync(path.join(bundle, "Contents", "Resources", "icon.icns"), "utf8"), "icns", "icon copied from the app");
});

test("bad arguments exit 2 with usage; a missing app exits 1", () => {
  assert.equal(run("frobnicate").status, 2);
  assert.equal(run("launch", "--env", "NOEQUALS").status, 2);
  assert.equal(run("attach", "--wait", "soon").status, 2);
  for (const command of ["launch", "attach", "status", "install-agent"]) {
    const missing = run(command, "--app", "/nonexistent/X.app");
    assert.equal(missing.status, 1, command);
    assert.match(missing.stderr, /is not an app bundle/, command);
  }
});

function dryRunPlist(t) {
  const { root, app } = fixtureApp(t);
  const home = path.join(root, "home");
  const result = runWithHome(home, "install-agent", "--dry-run", "--app", app);
  assert.equal(result.status, 0, result.stderr);
  const plistPath = path.join(home, "Library", "LaunchAgents", "dev.t3ext.reattach.plist");
  assert.ok(result.stdout.startsWith(`Would write ${plistPath}:`), result.stdout);
  assert.equal(fs.existsSync(path.join(home, "Library")), false, "dry run writes nothing");
  const content = result.stdout.slice(result.stdout.indexOf("<?xml"), result.stdout.indexOf("</plist>") + "</plist>\n".length);
  const file = path.join(root, "agent.plist");
  fs.writeFileSync(file, content);
  return { root, app, home, file, stdout: result.stdout };
}

test("install-agent --dry-run prints a valid LaunchAgent that watches the app's Info.plist", (t) => {
  const { app, home, file, stdout } = dryRunPlist(t);
  execFileSync("plutil", ["-lint", file]);
  const plist = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
  assert.equal(plist.Label, "dev.t3ext.reattach");
  assert.deepEqual(plist.WatchPaths, [path.join(app, "Contents", "Info.plist")]);
  assert.equal(plist.ThrottleInterval, 30);
  assert.equal(plist.RunAtLoad, undefined, "runs only when the watched file changes");
  const log = path.join(home, "Library", "Logs", "t3ext.log");
  assert.deepEqual([plist.StandardOutPath, plist.StandardErrorPath], [log, log]);
  const [shell, flag, script, name, ...args] = plist.ProgramArguments;
  assert.deepEqual([shell, flag, name], ["/bin/sh", "-c", "t3ext-reattach"]);
  assert.deepEqual(args, [app, CLI, process.execPath, "120000"], "app, CLI, fallback node, wait; passed as arguments, never spliced into the script");
  execFileSync("sh", ["-n", "-c", script]);
  assert.match(script, /ELECTRON_RUN_AS_NODE=1 "\$NODE" "\$CLI" attach --app "\$APP" --wait "\$WAIT_MS"/);
  assert.match(script, /"\$FALLBACK_NODE" "\$CLI" attach --app "\$APP" --wait "\$WAIT_MS"/);
  assert.doesNotMatch(script, /\blaunch\b|open -a/, "the agent never activates T3");
  assert.match(stdout, new RegExp(`launchctl bootstrap gui/${process.getuid()} `));
});

test("the agent script runs attach on T3's binary as node, falls back to the recorded node, and notifies only on failure", (t) => {
  const { root, file } = dryRunPlist(t);
  const plist = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
  const script = plist.ProgramArguments[2];
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const app = path.join(root, "Stub.app");
  const stub = path.join(app, "Contents", "MacOS", "Stub");
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  fs.writeFileSync(path.join(app, "Contents", "Info.plist"), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Stub</string></dict></plist>');
  const setRunAsNode = (bit) => {
    fs.mkdirSync(path.dirname(frameworkBinary(app)), { recursive: true });
    fs.writeFileSync(frameworkBinary(app), Buffer.concat([SENTINEL, Buffer.from([1, 1]), Buffer.from(bit)]));
  };
  const calls = path.join(root, "calls");
  const recorder = (name, status) => `#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(calls)}\nexit ${status}\n`;
  fs.writeFileSync(stub, recorder("app-binary", 0), { mode: 0o755 });
  // A real node for the fuse check (`-e`), a recorder for the CLI run.
  fs.writeFileSync(path.join(bin, "fallback-node"), `#!/bin/sh\n[ "$1" = "-e" ] && exec ${JSON.stringify(process.execPath)} "$@"\n${recorder("fallback", 4).slice(10)}`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "osascript"), recorder("notify", 0), { mode: 0o755 });
  const agent = () => {
    fs.rmSync(calls, { force: true });
    const shimmed = script.replaceAll("/usr/bin/osascript", path.join(bin, "osascript")).replaceAll("sleep 3", "sleep 0");
    const result = spawnSync("/bin/sh", ["-c", shimmed, "t3ext-reattach", app, CLI, path.join(bin, "fallback-node"), "5000"], { encoding: "utf8" });
    return { ...result, calls: fs.readFileSync(calls, "utf8").trim().split("\n") };
  };
  const attach = `${CLI} attach --app ${app} --wait 5000`;
  const notify = 'notify -e display notification "Extensions were not re-attached after T3 Code restarted. See ~/Library/Logs/t3ext.log" with title "t3ext"';

  setRunAsNode("1");
  let result = agent();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, ["app-binary -e 0", `app-binary ${attach}`]);

  fs.chmodSync(stub, 0o644);
  result = agent();
  assert.equal(result.status, 4, "the CLI's failure is the agent's exit status");
  assert.deepEqual(result.calls, [`fallback ${attach}`, notify], "the binary that cannot run is never run as the CLI");
  assert.match(result.stdout, /cannot run as node; using .*fallback-node/);

  fs.chmodSync(stub, 0o755);
  setRunAsNode("0");
  result = agent();
  assert.deepEqual(result.calls, [`fallback ${attach}`, notify], "with RunAsNode off, T3's binary is never started");

  setRunAsNode("1");
  fs.writeFileSync(stub, `#!/bin/sh\necho "app-binary $*" >> ${JSON.stringify(calls)}\n[ "$1" = "-e" ] && exit 0\nexit 3\n`, { mode: 0o755 });
  result = agent();
  assert.equal(result.status, 3);
  assert.deepEqual(
    result.calls,
    ["app-binary -e 0", `app-binary ${attach}`, 'notify -e display notification "T3 Code updated and runs without extensions. Quit it and open it again to load them." with title "t3ext"'],
    "exit 3 (restart needed) gets its own notification",
  );
});

function patchableApp(t, inspectFuse) {
  const { root, app } = fixtureApp(t);
  const plist = path.join(app, "Contents", "Info.plist");
  fs.writeFileSync(plist, fs.readFileSync(plist, "utf8").replace("<dict>", `<dict><key>CFBundleIdentifier</key><string>dev.t3ext.test.${crypto.randomUUID()}</string><key>CFBundleShortVersionString</key><string>1.0</string>`));
  fs.mkdirSync(path.dirname(frameworkBinary(app)), { recursive: true });
  fs.writeFileSync(frameworkBinary(app), Buffer.concat([SENTINEL, Buffer.from([1, 4]), Buffer.from(`100${inspectFuse}`)]));
  const archive = path.join(app, "Contents", "Resources", "app.asar");
  asar.build(archive, { "package.json": JSON.stringify({ main: "boot.cjs" }), "boot.cjs": "start();\n" });
  // What patch runs once before editing the bundle, as T3's binary in Node mode.
  fs.mkdirSync(path.join(app, "Contents", "MacOS"));
  fs.writeFileSync(path.join(app, "Contents", "MacOS", "Fixture"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return { root, app, archive, home: path.join(root, "home") };
}

const sha = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const HOST_ENTRY = path.join(__dirname, "..", "host", "index.cjs");

test("patch with the inspect fuse off patches the app; status shows it; unpatch restores it and forgets the app", (t) => {
  const { app, archive, home } = patchableApp(t, "0");
  const original = sha(archive);
  const patched = runWithHome(home, "patch", "--app", app);
  assert.equal(patched.status, 0, patched.stderr);
  assert.match(patched.stdout, new RegExp(`Patched .*: its app\\.asar now loads ${HOST_ENTRY.replace(/[.+]/g, "\\$&")}`));
  assert.match(patched.stdout, /Extensions load the next time T3 Code starts/);
  assert.equal(patch.inspect(app).hostEntry, HOST_ENTRY);
  assert.equal(patch.optedIn(app, home), true);

  const again = runWithHome(home, "patch", "--app", app);
  assert.match(again.stdout, /is already patched/);

  const status = runWithHome(home, "status", "--app", app);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /inspect fuse +off/);
  assert.match(status.stdout, new RegExp(`patch +allowed, app\\.asar patched to load ${HOST_ENTRY.replace(/[.+]/g, "\\$&")} \\(original kept\\)`));

  const unpatched = runWithHome(home, "unpatch", "--app", app);
  assert.equal(unpatched.status, 0, unpatched.stderr);
  assert.match(unpatched.stdout, /Restored the original app\.asar/);
  assert.equal(sha(archive), original);
  assert.equal(patch.optedIn(app, home), false);
  assert.match(runWithHome(home, "status", "--app", app).stdout, /patch +not allowed, app\.asar is original/);
  assert.match(runWithHome(home, "unpatch", "--app", app).stdout, /was not patched; nothing to restore/);
});

test("patch with the inspect fuse on only allows patching and leaves the app unchanged", (t) => {
  const { app, archive, home } = patchableApp(t, "1");
  const original = sha(archive);
  const result = runWithHome(home, "patch", "--app", app);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /left it unchanged: its inspect fuse is on/);
  assert.equal(sha(archive), original);
  assert.equal(patch.optedIn(app, home), true);
});

test("patch refuses an app without app.asar and allows nothing", (t) => {
  const { app, archive, home } = patchableApp(t, "0");
  fs.rmSync(archive);
  const result = runWithHome(home, "patch", "--app", app);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /app\.asar does not exist/);
  assert.equal(patch.optedIn(app, home), false);
});

test("uninstall-agent --dry-run names the job and the plist without touching either", (t) => {
  const { root } = fixtureApp(t);
  const home = path.join(root, "home");
  const result = runWithHome(home, "uninstall-agent", "--dry-run");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`launchctl bootout gui/${process.getuid()}/dev\\.t3ext\\.reattach`));
  assert.match(result.stdout, new RegExp(`remove ${path.join(home, "Library", "LaunchAgents", "dev.t3ext.reattach.plist").replace(/[.+]/g, "\\$&")}`));
});
