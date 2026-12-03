"use strict";

// End to end for the patch route, on a clone of the real app with the inspect fuse off:
// t3ext patch edits the clone's app.asar, launch opens it and the app loads the host itself,
// an update (the original archive back) while T3 runs is patched again by attach, which asks for
// a restart (exit 3), a start like the Dock's loads the host, and unpatch restores a valid
// signature. Usage: node test/e2e-patch.cjs   (T3EXT_E2E_APP overrides the source app)

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const h = require("./harness.cjs");
const { runningPid } = require("../src/launcher.cjs");
const patch = require("../src/patch.cjs");
const { hostAnswers } = require("../host/presence.cjs");

const SOURCE_APP = h.sourceApp();
const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "bin", "t3ext.cjs");
const HOST_ENTRY = path.join(ROOT, "host", "index.cjs");

const step = (message) => console.log(`ok - ${message}`);

function signature(app) {
  const result = spawnSync("codesign", ["--verify", "--strict", app], { encoding: "utf8" });
  return result.status === 0 ? "valid" : result.stderr.trim();
}

async function main() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3ext-e2e-patch-")));
  console.log(`# work dir ${dir}`);
  try {
    const app = h.cloneApp(SOURCE_APP, dir);
    const resigned = h.setInspectFuse(app, "off");
    step(resigned ? `${SOURCE_APP} ships the inspect fuse on: the clone has it off, signed ad hoc` : `the clone of ${SOURCE_APP} has the inspect fuse off, as shipped`);
    assert.equal(signature(app), "valid");
    const { archive, backup } = patch.files(app);
    const originalSize = fs.statSync(archive).size;

    const home = path.join(dir, "home");
    const fakeHome = path.join(dir, "fakehome");
    fs.mkdirSync(path.join(home, "extensions"), { recursive: true });
    fs.mkdirSync(fakeHome);
    fs.symlinkSync(path.join(__dirname, "fixtures", "sample"), path.join(home, "extensions", "sample"));
    const env = { ...process.env, HOME: fakeHome };
    delete env.ELECTRON_RUN_AS_NODE;
    // Like T3 Code+ and the LaunchAgent, run the CLI on the app's own binary as Node, whose fs
    // treats app.asar as a folder unless the CLI turns that off.
    const executable = execFileSync("plutil", ["-extract", "CFBundleExecutable", "raw", path.join(app, "Contents", "Info.plist")], { encoding: "utf8" }).trim();
    const appNode = path.join(app, "Contents", "MacOS", executable);
    const cli = (...args) => spawnSync(appNode, [CLI, ...args], { encoding: "utf8", env: { ...env, ELECTRON_RUN_AS_NODE: "1" } });
    const appEnv = ["--env", `HOME=${fakeHome}`, "--env", `T3CODE_HOME=${home}`, "--env", "T3CODE_DISABLE_AUTO_UPDATE=1"];
    const openLikeDock = (port) => execFileSync("open", ["-a", app, ...appEnv, "--args", `--remote-debugging-port=${port}`, "--use-mock-keychain"], { env });
    const quit = async () => {
      assert.deepEqual(await h.killUnder(dir), [], "every clone process exited");
    };

    const refused = cli("attach", "--app", app);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /fuse off.*run: t3ext patch --app/s);
    assert.equal(patch.inspect(app).patched, false);
    step("not opted in: attach refuses, names `t3ext patch`, and leaves app.asar alone");

    const patched = cli("patch", "--app", app);
    assert.equal(patched.status, 0, patched.stderr);
    assert.match(patched.stdout, /Patched .*its app\.asar now loads/);
    assert.deepEqual(patch.inspect(app), { main: patch.inspect(app).main, patched: true, hostEntry: HOST_ENTRY, backup: true });
    assert.equal(fs.statSync(backup).size, originalSize, "the original is kept beside it");
    assert.match(signature(app), /a sealed resource is missing or invalid/);
    step(`t3ext patch edited app.asar (start file ${patch.inspect(app).main}) and kept the original; codesign now reports the bundle as modified`);

    const port = await h.freePort();
    const launched = cli("launch", "--app", app, ...appEnv, "--", `--remote-debugging-port=${port}`, "--use-mock-keychain");
    assert.equal(launched.status, 0, launched.stderr);
    assert.match(launched.stdout, /Started .* \(pid (\d+)\); its patched app\.asar loaded the extension host\./);
    const pid = Number(launched.stdout.match(/pid (\d+)/)[1]);
    step(`launch opened the patched clone (pid ${pid}), and it loaded the host itself`);

    let page = await h.appPage(port, 90_000);
    await h.waitFor("the sample renderer", () => page.evaluate("!!window.__t3extSample"), { timeoutMs: 30_000 });
    assert.deepEqual(await page.evaluate("window.t3ext.list().then((list) => list.map((e) => e.id))"), ["builtin:extension-manager", "sample"]);
    assert.deepEqual(await page.evaluate("window.__t3extSample.ext.main.invoke(2, 3)"), { from: "sample", sum: 5, pid });
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, "sample-main-ran.json"), "utf8")).pid, pid);
    page.close();
    step("the sample's style, renderer.js and main.js run, and window.t3ext lists it");

    const status = cli("status", "--app", app);
    assert.match(status.stdout, /host loaded +yes/);
    assert.match(status.stdout, /inspect fuse +off/);
    assert.match(status.stdout, /patch +allowed, app\.asar patched to load .*\(original kept\)/);
    step("status: host loaded, fuse off, patch allowed and applied");
    await quit();

    // An update delivers a fresh, unpatched bundle and restarts T3 from it.
    fs.renameSync(backup, archive);
    openLikeDock(await h.freePort());
    await h.waitFor("the updated clone to run", () => runningPid(app), { timeoutMs: 60_000 });
    const attached = cli("attach", "--app", app, "--wait", "60000");
    assert.equal(attached.status, 3, `${attached.stdout}\n${attached.stderr}`);
    assert.match(attached.stderr, /started before its app\.asar was patched, so it runs without extensions\. Quit T3 Code/);
    assert.equal(patch.inspect(app).patched, true);
    step("after an update, attach (what the LaunchAgent runs) patched the new app.asar and exited 3: T3 needs a restart");
    await quit();

    const dockPort = await h.freePort();
    openLikeDock(dockPort);
    const dockPid = await h.waitFor("the clone to start", () => runningPid(app), { timeoutMs: 60_000 });
    await h.waitFor("the host to answer", () => hostAnswers(dockPid), { timeoutMs: 60_000 });
    page = await h.appPage(dockPort, 90_000);
    await h.waitFor("window.t3ext", () => page.evaluate("typeof window.t3ext === 'object'"), { timeoutMs: 30_000 });
    page.close();
    step("opened like the Dock does, without t3ext, the patched clone loads the host");
    await quit();

    const unpatched = cli("unpatch", "--app", app);
    assert.equal(unpatched.status, 0, unpatched.stderr);
    assert.equal(fs.existsSync(backup), false);
    assert.equal(fs.statSync(archive).size, originalSize);
    assert.equal(signature(app), "valid");
    assert.equal(patch.optedIn(app, fakeHome), false);
    step("unpatch restored the original app.asar: the code signature is valid again, and the app is no longer opted in");
  } finally {
    const left = await h.killUnder(dir);
    if (left.length) console.log(`# still running: ${left.join(", ")}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().then(
  () => console.log("# e2e-patch passed"),
  (error) => {
    console.error(error);
    process.exitCode = 1;
  },
);
