"use strict";

// End to end on an untouched clone of the real app:
// T3 Code+.app -> t3ext launch (on T3's own binary) -> open --inspect-brk -> host injected.
// Usage: node test/e2e.cjs [--keep]   (T3EXT_E2E_APP overrides the source app)

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const h = require("./harness.cjs");
const { runningPid } = require("../src/launcher.cjs");

const SOURCE_APP = h.sourceApp();
const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "bin", "t3ext.cjs");
const DOCS = path.join(ROOT, "docs");
const SHOTS = path.join(os.tmpdir(), "t3ext-e2e-shots");
const keep = process.argv.includes("--keep");
const LONG_ID = "longextensionfolder".repeat(5);
const EXAMPLES = ["hide-offline-threads", "project-groups", "settle-boom", "streaming-mode", "thread-doom", "thread-tree", "workspace-default"];
const ran = (id) => `window[Symbol.for("t3ext.page")]?.ran(${JSON.stringify(id)}) === true`;

const step = (message) => console.log(`ok - ${message}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function evaluateUntil(page, what, expression, timeoutMs = 20_000) {
  return h.waitFor(what, () => page.evaluate(expression), { timeoutMs });
}

const KEYS = { Tab: [9, "Tab"], Escape: [27, "Escape"], Enter: [13, "Enter", "\r"], " ": [32, "Space", " "] };

async function press(page, key, { shift = false } = {}) {
  const [windowsVirtualKeyCode, code, text] = KEYS[key];
  const event = { key, code, windowsVirtualKeyCode, modifiers: shift ? 8 : 0 };
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", ...event, ...(text ? { text } : {}) });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
}

const FOCUS_STATE = `(() => {
  const dialog = document.querySelector("[data-t3ext-manager] .t3ext-dialog");
  const buttons = dialog ? [...dialog.querySelectorAll("button")].filter((b) => b.offsetParent !== null) : [];
  const active = document.activeElement;
  return { open: !!dialog, inside: !!dialog && dialog.contains(active), index: buttons.indexOf(active), count: buttons.length, nav: !!active.closest("[data-t3ext-nav]") };
})()`;

const focusButton = (which) => `(() => {
  const buttons = [...document.querySelectorAll("[data-t3ext-manager] .t3ext-dialog button")].filter((b) => b.offsetParent !== null);
  buttons.at(${which}).focus();
})()`;

// Rows whose text box overlaps their controls, or that scroll sideways.
const LAYOUT_PROBLEMS = `(() => {
  const problems = [];
  for (const row of document.querySelectorAll("[data-t3ext-manager] .t3ext-row")) {
    const id = row.dataset.extensionId.slice(0, 24);
    if (row.scrollWidth > row.clientWidth) problems.push(id + ": scrollWidth " + row.scrollWidth + " > clientWidth " + row.clientWidth);
    const range = document.createRange();
    range.selectNodeContents(row.querySelector(".t3ext-row-main"));
    const text = range.getBoundingClientRect();
    const controls = row.querySelector(".t3ext-row-actions").getBoundingClientRect();
    if (text.left < controls.right && text.right > controls.left && text.top < controls.bottom && text.bottom > controls.top) {
      problems.push(id + ": text " + JSON.stringify(text) + " overlaps controls " + JSON.stringify(controls));
    }
  }
  const long = document.querySelector('[data-extension-id="${LONG_ID}"]');
  return { problems, viewport: innerWidth, clientWidth: long.clientWidth, scrollWidth: long.scrollWidth };
})()`;

function fixture(extensionsDir, id, manifest, files = {}) {
  const dir = path.join(extensionsDir, id);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  return dir;
}

// T3 shows onboarding to a fresh home and redirects every route to it until it is done.
// Only these buttons are clicked; anything else fails the run instead of guessing.
async function reachSettings(page) {
  const seen = [];
  for (let i = 0; i < 10; i++) {
    const state = await page.evaluate(`(async () => {
      if (!location.hash.startsWith("#/welcome")) location.hash = "#/settings/general";
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return {
        hash: location.hash,
        sidebar: [...document.querySelectorAll('ul[data-sidebar="menu"] li')].some((li) => li.textContent.trim() === "Appearance"),
        buttons: [...document.querySelectorAll("button")].map((b) => b.textContent.trim()).filter(Boolean),
      };
    })()`);
    if (state.hash.startsWith("#/settings") && state.sidebar) return seen;
    if (!state.hash.startsWith("#/welcome")) continue;
    const next = ["Continue", "Do not import projects"].find((label) => state.buttons.includes(label));
    assert.ok(next, `onboarding step has a known safe button; saw: ${JSON.stringify(state.buttons)}`);
    seen.push(next);
    await page.evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === ${JSON.stringify(next)}).click()`);
  }
  throw new Error(`could not reach settings; clicked ${JSON.stringify(seen)}`);
}

async function mouseClick(page, x, y) {
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

// ext.t3.request on T3's own socket, then Workspace Default's pin in a new thread's Workspace menu.
// The menu closes when the CDP session that opened it detaches, so it all runs on one session.
async function checkWorkspaceDefault(page, dir, environmentId) {
  const repo = path.join(dir, "demo-repo");
  fs.mkdirSync(repo);
  execFileSync("sh", ["-c", "git init -q -b main && git -c user.email=e2e@example.com -c user.name=e2e commit -q --allow-empty -m init"], { cwd: repo });
  const projectId = await page.evaluate(`(async () => {
    const { t3 } = window.__t3extSample.ext;
    const config = await t3.request(${JSON.stringify(environmentId)}, "server.getConfig");
    if (config.environment.environmentId !== ${JSON.stringify(environmentId)}) throw new Error("server.getConfig answered for " + config.environment.environmentId);
    const project = await t3.request(${JSON.stringify(environmentId)}, "projects.mutate", { type: "project.create", commandId: crypto.randomUUID(), projectId: crypto.randomUUID(), title: "demo-repo", workspaceRoot: ${JSON.stringify(repo)}, createdAt: new Date().toISOString() });
    return project.id;
  })()`);
  step("ext.t3.request reaches the clone's server on T3's own socket: server.getConfig names its environment, projects.mutate added a git project");
  const unknown = await page.evaluate(`(async () => {
    const { t3 } = window.__t3extSample.ext;
    const started = Date.now();
    const error = await t3.request(${JSON.stringify(environmentId)}, "server.noSuchMethod").then(() => null, (error) => error);
    const again = await t3.request(${JSON.stringify(environmentId)}, "server.noSuchMethod").then(() => null, (error) => error);
    const settings = await t3.request(${JSON.stringify(environmentId)}, "server.getSettings");
    return { unknownTag: error?.unknownTag, ms: Date.now() - started, again: again?.unknownTag, settings: !!settings.projectSettingsOverrides };
  })()`);
  assert.equal(unknown.unknownTag, true, "a tag the server does not know rejects with unknownTag");
  assert.equal(unknown.again, true);
  assert.ok(unknown.ms < 10_000, `the unknown tag rejected from the server's answer, not the timeout (${unknown.ms} ms)`);
  assert.equal(unknown.settings, true, "the environment answers again afterwards");
  step(`ext.t3.request: an unknown tag rejects from the server's answer in ${unknown.ms} ms, is not sent again, and the environment answers server.getSettings afterwards`);

  const key = `${environmentId}:${projectId}`;
  const TRIGGER = `document.querySelector('[data-composer-shortcut="composer.workspace"]')`;
  const item = (text) => `[...document.querySelectorAll('[data-slot="select-item"]')].find((i) => i.textContent.includes(${JSON.stringify(text)}))`;
  const saved = `window.__t3extSample.ext.t3.request(${JSON.stringify(environmentId)}, "server.getConfig").then((c) => c.settings.projectSettingsOverrides[${JSON.stringify(projectId)}] ?? null)`;
  // This run never finished onboarding, so home is the welcome page, whose Start opens a new thread.
  await page.evaluate('location.hash = "#/"');
  await evaluateUntil(page, "a new thread in demo-repo", `(() => {
    if (${TRIGGER}?.textContent.trim() === "Current checkout" && document.body.innerText.includes("demo-repo")) return true;
    const buttons = [...document.querySelectorAll("button")];
    (buttons.find((b) => b.getAttribute("aria-label") === "New thread in demo-repo") ?? (location.hash.startsWith("#/welcome") ? buttons.find((b) => b.textContent.trim() === "Start") : null))?.click();
    return false;
  })()`);
  await page.evaluate(`${TRIGGER}.focus()`);
  await press(page, "Enter");
  await evaluateUntil(page, "both pins, once the project's settings are read", `window.t3WorkspaceDefault.states[${JSON.stringify(key)}]?.phase === "ready" && document.querySelectorAll(".t3wd-pin:not([hidden])").length === 2`);

  const rowAt = await page.evaluate(`(() => { const r = ${item("New worktree")}.getBoundingClientRect(); return { x: r.x + 30, y: r.y + r.height / 2 }; })()`);
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...rowAt });
  const pinAt = await evaluateUntil(page, "the pin of the hovered row", `(() => {
    const r = ${item("New worktree")}.querySelector(".t3wd-pin").getBoundingClientRect();
    const at = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    return document.elementFromPoint(at.x, at.y)?.closest(".t3wd-pin") ? at : null;
  })()`);
  await mouseClick(page, pinAt.x, pinAt.y);
  await evaluateUntil(page, "New worktree pinned", `window.t3WorkspaceDefault.states[${JSON.stringify(key)}]?.pinned === "worktree" && window.t3WorkspaceDefault.states[${JSON.stringify(key)}].phase === "ready"`);
  assert.deepEqual(await page.evaluate(saved), { defaultThreadEnvMode: "worktree" });
  assert.deepEqual(await page.evaluate(`({ open: ${TRIGGER}.getAttribute("aria-expanded"), label: ${TRIGGER}.textContent.trim(), pin: ${item("New worktree")}.querySelector(".t3wd-pin").textContent })`), { open: "true", label: "Current checkout", pin: "Default" }, "the pin saves without picking the row or closing the menu");
  step("Workspace Default: the New worktree pin saved the project's own default on the server, and left the menu open on Current checkout");

  await mouseClick(page, pinAt.x, pinAt.y);
  await evaluateUntil(page, "the pin removed", `window.t3WorkspaceDefault.states[${JSON.stringify(key)}]?.pinned === null && window.t3WorkspaceDefault.states[${JSON.stringify(key)}].phase === "ready"`);
  assert.equal(await page.evaluate(saved), null, "unpinning the only override removes the project's entry");
  await press(page, "Escape");
  step("Workspace Default: clicking Default again removed the project's override");
}

async function main() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3ext-e2e-")));
  console.log(`# work dir ${dir}`);
  try {
    const app = h.cloneApp(SOURCE_APP, dir);
    const resigned = h.enableInspectFuse(app);
    execFileSync("codesign", ["--verify", "--deep", "--strict", app]);
    step(resigned ? `${SOURCE_APP} ships the inspect fuse off: the clone has it on, with a valid ad hoc signature` : "the clone keeps a valid code signature (nothing in the bundle is modified)");

    const home = path.join(dir, "home");
    const fakeHome = path.join(dir, "fakehome");
    fs.mkdirSync(path.join(home, "extensions"), { recursive: true });
    fs.mkdirSync(fakeHome);
    fs.symlinkSync(path.join(__dirname, "fixtures", "sample"), path.join(home, "extensions", "sample"));

    const launcherDir = path.join(dir, "launcher");
    fs.mkdirSync(launcherDir);
    execFileSync(process.execPath, [CLI, "install-launcher", "--app", app, "--dest", launcherDir], { stdio: "inherit" });
    const wrapper = path.join(launcherDir, "T3 Code+.app");
    execFileSync("codesign", ["--verify", "--strict", wrapper]);
    step("install-launcher built an ad-hoc signed T3 Code+.app");

    const rendererPort = await h.freePort();
    const launchArgs = [
      `--env HOME=${fakeHome}`,
      `--env T3CODE_HOME=${home}`,
      "--env T3CODE_DISABLE_AUTO_UPDATE=1",
      `-- --remote-debugging-port=${rendererPort} --use-mock-keychain`,
    ].join(" ");
    const openEnv = { ...process.env };
    delete openEnv.ELECTRON_RUN_AS_NODE;
    execFileSync("open", [wrapper, "--env", `HOME=${fakeHome}`, "--env", `T3EXT_APP=${app}`, "--env", `T3EXT_LAUNCH_ARGS=${launchArgs}`], { env: openEnv });

    const logFile = path.join(fakeHome, "Library", "Logs", "t3ext.log");
    const log = await h.waitFor("the launcher log line", () => fs.existsSync(logFile) && /Started|did not|failed/.test(fs.readFileSync(logFile, "utf8")) && fs.readFileSync(logFile, "utf8"), { timeoutMs: 60_000 });
    const started = log.match(/Started .* \(pid (\d+)\) with the extension host\. Inspector 127\.0\.0\.1:(\d+) closed\./);
    assert.ok(started, `launcher reports a started app with a closed inspector; log:\n${log}`);
    assert.doesNotMatch(log, /cannot run as node/, "launcher ran on T3's own binary, not the fallback node");
    const pid = Number(started[1]);
    const inspectorPort = Number(started[2]);
    step(`T3 Code+ started the clone (pid ${pid}) and injected the host; inspector ${inspectorPort} closed`);

    assert.equal(Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim()), 1, "T3's parent is launchd");
    step("T3 was started by LaunchServices (parent pid 1), not as a child of the launcher");
    await assert.rejects(h.targets(inspectorPort), "nothing answers on the inspector port after launch");
    step("inspector port refuses connections after injection");

    const page = await h.appPage(rendererPort, 90_000);
    await evaluateUntil(page, "the sample renderer marker", "!!window.__t3extSample");
    step("sample renderer.js ran in the t3code:// page");
    assert.equal(await page.evaluate(`getComputedStyle(document.documentElement).getPropertyValue("--t3ext-sample").trim()`), "applied");
    step("sample style.css applied (computed --t3ext-sample is 'applied')");
    assert.equal(await page.evaluate("typeof window.t3ext"), "object");
    const ids = await page.evaluate("window.t3ext.list().then((list) => list.map((e) => e.id))");
    assert.deepEqual(ids, ["builtin:extension-manager", "sample"]);
    step(`window.t3ext.list() returns ${JSON.stringify(ids)}`);

    const mainMarker = JSON.parse(fs.readFileSync(path.join(home, "sample-main-ran.json"), "utf8"));
    assert.equal(mainMarker.pid, pid, "main.js ran inside T3's main process");
    assert.equal(mainMarker.hasApp, true, "main.js received electron");
    step("sample main.js ran in the main process and received { id, dir, electron }");
    assert.deepEqual(await page.evaluate("window.__t3extSample.ext.main.invoke(2, 3)"), { from: "sample", sum: 5, pid });
    await assert.rejects(page.evaluate(`window.t3ext.invoke("builtin:extension-manager")`), /has no main\.js handler/);
    step("ext.main.invoke reaches the sample's main.js handler through the real preload; an extension without one is refused");

    await assert.rejects(page.evaluate(`window.t3ext.remove("builtin:extension-manager")`), /built in and cannot be removed/);
    step("removing the builtin manager is refused");

    assert.equal(await page.evaluate("window.__t3extSample.id"), "sample");
    step("sample renderer.js got its folder name as extensionId");
    const config = await page.evaluate(`(async () => {
      const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
      const heard = [];
      const stop = window.t3ext.onConfigChange((id, value) => heard.push([id, value]));
      const before = await window.t3ext.getConfig("sample");
      const saved = await window.t3ext.setConfig("sample", { picked: ["a"], skip: undefined });
      await settle();
      stop();
      await window.t3ext.setConfig("sample", { picked: ["b"] });
      await settle();
      const after = await window.t3ext.getConfig("sample");
      const file = await window.t3ext.setConfig("sample", null);
      return { before, saved, heard, after, file };
    })()`);
    assert.deepEqual(config, { before: null, saved: { picked: ["a"] }, heard: [["sample", { picked: ["a"] }]], after: { picked: ["b"] }, file: null });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "extensions.json"), "utf8")).config, {}, "null deleted the entry on disk");
    await assert.rejects(page.evaluate(`window.t3ext.setConfig("nope", 1)`), /No extension with id "nope"/);
    step("config round-trips through the real preload; onConfigChange hears the change, then stops; unknown ids are refused");
    const viaExt = await page.evaluate(`(async () => {
      const { config } = window.__t3extSample.ext;
      const heard = [];
      const stop = config.subscribe((value) => heard.push(value));
      await Promise.all([config.update(() => ({ n: 1 })), config.update((value) => ({ n: value.n + 1 }))]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      stop();
      await config.update(() => null);
      return heard;
    })()`);
    assert.deepEqual(viaExt, [null, { n: 1 }, { n: 2 }]);
    step("ext.config: writes queue in order, and the extension hears each saved value once, its own broadcast included");

    const exe = path.join(app, "Contents", "MacOS", path.basename(app, ".app"));
    const again = execFileSync(exe, [CLI, "launch", "--app", app], { encoding: "utf8", env: { ...openEnv, ELECTRON_RUN_AS_NODE: "1", HOME: fakeHome } });
    assert.match(again, new RegExp(`is already running \\(pid ${pid}\\) with the extension host; brought it to the front`));
    assert.equal(runningPid(app), pid, "LaunchServices still reports the original instance");
    step("a second launch only activates the running app");

    process.kill(pid, "SIGUSR1");
    const mainTarget = await h.waitFor("the SIGUSR1 inspector", async () => (await h.targets(inspectorPort))[0], { timeoutMs: 10_000 });
    const main = await h.Cdp.connect(mainTarget.webSocketDebuggerUrl);
    const menu = await main.evaluate(`(() => {
      const { Menu } = process.mainModule.require("electron");
      const item = Menu.getApplicationMenu().getMenuItemById("t3ext-menu");
      return { top: Menu.getApplicationMenu().items.map((i) => i.label), sub: item && item.submenu.items.map((i) => i.label) };
    })()`);
    assert.ok(menu.top.includes("Extensions"), `application menu has Extensions; saw ${JSON.stringify(menu.top)}`);
    assert.deepEqual(menu.sub, ["Manage Extensions…", "Open Extensions Folder", "", "Reload Window"]);
    step(`application menu: ${JSON.stringify(menu.top)}; Extensions submenu ${JSON.stringify(menu.sub)}`);
    const minimumSizes = await main.evaluate(`process.mainModule.require("electron").BrowserWindow.getAllWindows().map((w) => w.getMinimumSize())`);
    step(`T3's window minimum sizes are ${JSON.stringify(minimumSizes)}, so the 500px layout check emulates the viewport`);

    const clicked = await reachSettings(page);
    step(`reached Settings > General (onboarding clicks: ${JSON.stringify(clicked)})`);

    await main.evaluate(`process.mainModule.require("electron").Menu.getApplicationMenu().getMenuItemById("t3ext-menu").submenu.items[0].click()`);
    await evaluateUntil(page, "the manager modal", `document.querySelectorAll("[data-t3ext-manager] .t3ext-row").length === 2`);
    step("Extensions > Manage Extensions… opens the manager with 2 rows");
    await sleep(300);
    await h.screenshot(page, path.join(DOCS, "manager.png"));
    step("saved docs/manager.png");
    await page.evaluate(`document.querySelector("[data-t3ext-manager] .t3ext-close").click()`);
    await main.evaluate(`setImmediate(() => process.mainModule.require("node:inspector").close()), "closing"`);
    main.close();

    await evaluateUntil(page, "the settings nav item", `!!document.querySelector("[data-t3ext-nav]") && document.querySelector("[data-t3ext-nav]").textContent.trim() === "Extensions"`);
    const navClasses = await page.evaluate(`(() => {
      const ours = document.querySelector("[data-t3ext-nav] button").className;
      const native = [...document.querySelectorAll('[data-sidebar="menu-item"]:not([data-t3ext-nav]) button')].find((b) => b.textContent.trim() === "Appearance").className;
      return ours === native;
    })()`);
    assert.equal(navClasses, true, "nav item uses the same classes as T3's own items");
    await h.screenshot(page, path.join(DOCS, "settings-nav.png"));
    step("settings sidebar has a native-looking Extensions item; saved docs/settings-nav.png");
    await page.evaluate(`document.querySelector("[data-t3ext-nav] button").click()`);
    await evaluateUntil(page, "the manager from the nav item", `!!document.querySelector("[data-t3ext-manager]")`);
    step("clicking the nav item opens the manager");
    await page.evaluate(`document.querySelector("[data-t3ext-manager] .t3ext-close").click()`);
    await page.evaluate(`[...document.querySelectorAll('[data-sidebar="menu-item"] button')].find((b) => b.textContent.trim() === "Appearance").click()`);
    await evaluateUntil(page, "Settings > Appearance with the nav item", `location.hash.startsWith("#/settings/appearance") && !!document.querySelector("[data-t3ext-nav]")`);
    step("the nav item survives navigating to Settings > Appearance");

    const extensionsDir = path.join(home, "extensions");
    fs.mkdirSync(path.join(fixture(extensionsDir, "a-dir-renderer", { name: "Directory renderer" }), "renderer.js"));
    const unreadable = path.join(fixture(extensionsDir, "a-unreadable", { name: "Unreadable renderer" }, { "renderer.js": "window.__t3extUnreadable = true;" }), "renderer.js");
    fs.chmodSync(unreadable, 0);
    fixture(extensionsDir, "a-throws", { name: "Throws while loading" }, { "renderer.js": 'throw new Error("boom while loading");' });
    fixture(extensionsDir, LONG_ID, { name: "VeryLongExtensionName".repeat(9), version: "1.0.0", description: "VeryLongDescription".repeat(25) });
    await page.evaluate("location.reload()");
    await sleep(1000);
    await evaluateUntil(page, "the sample renderer, listed after three failing extensions", `document.readyState === 'complete' && ${ran("builtin:extension-manager")} && !!window.__t3extSample`);
    assert.equal(await page.evaluate("window.__t3extUnreadable"), undefined, "the unreadable renderer did not run");
    const errors = await page.evaluate("window.t3ext.list().then((list) => Object.fromEntries(list.map((e) => [e.id, e.error])))");
    assert.equal(errors["a-dir-renderer"], "renderer.js is not a file");
    assert.match(errors["a-unreadable"], /^renderer\.js: EACCES/);
    assert.equal(errors["a-throws"], "renderer.js: boom while loading");
    assert.equal(errors.sample, null);
    step(`a directory named renderer.js, an unreadable one and one that throws do not stop later extensions; errors ${JSON.stringify([errors["a-dir-renderer"], errors["a-unreadable"].slice(0, 30), errors["a-throws"]])}`);

    await page.evaluate(`document.querySelector("[data-t3ext-nav] button").focus()`);
    await press(page, "Enter");
    await evaluateUntil(page, "the manager opened from the keyboard", `document.querySelectorAll("[data-t3ext-manager] .t3ext-row").length === 6`);
    assert.match(await page.evaluate(`document.querySelector('[data-extension-id="a-dir-renderer"] .t3ext-error').textContent`), /renderer\.js is not a file/);
    assert.equal(await page.evaluate(`document.querySelector('[data-extension-id="a-throws"] .t3ext-error').textContent`), "renderer.js: boom while loading");
    step("the manager shows the directory renderer's error, and the error a renderer threw while loading");
    let focus = await page.evaluate(FOCUS_STATE);
    assert.equal(focus.inside, true, "opening moves focus into the dialog");
    await page.evaluate(focusButton(0));
    await press(page, "Tab", { shift: true });
    focus = await page.evaluate(FOCUS_STATE);
    assert.deepEqual([focus.inside, focus.index], [true, focus.count - 1], "Shift+Tab on the first control wraps to the last");
    await press(page, "Tab", { shift: true });
    focus = await page.evaluate(FOCUS_STATE);
    assert.deepEqual([focus.inside, focus.index], [true, focus.count - 2], "Shift+Tab on the last control moves back inside");
    await page.evaluate(focusButton(-1));
    await press(page, "Tab");
    focus = await page.evaluate(FOCUS_STATE);
    assert.deepEqual([focus.inside, focus.index], [true, 0], "Tab on the last control wraps to the first");
    step(`Tab and Shift+Tab stay inside the manager at both ends (${focus.count} buttons)`);

    const longSwitch = `document.querySelector('[data-extension-id="${LONG_ID}"] [role="switch"]')`;
    await page.evaluate(`${longSwitch}.focus()`);
    for (const checked of ["false", "true"]) {
      await press(page, " ");
      await evaluateUntil(page, `the switch to read ${checked}`, `${longSwitch}.getAttribute("aria-checked") === "${checked}"`);
      assert.equal(await page.evaluate(`document.activeElement === ${longSwitch}`), true, "focus stays on the switch after the list re-renders");
    }
    await page.evaluate(focusButton(-1));
    assert.equal(await page.evaluate("document.activeElement.textContent"), "Reload", "the Reload notice joins the focus cycle");
    await press(page, "Tab");
    assert.equal((await page.evaluate(FOCUS_STATE)).index, 0, "Tab on Reload wraps to the first control");
    step("toggling a switch from the keyboard keeps focus on it; the Reload button joins the cycle");

    await press(page, "Escape");
    focus = await page.evaluate(FOCUS_STATE);
    assert.deepEqual([focus.open, focus.nav], [false, true], "Escape closes the manager and focus returns to the nav item");
    await press(page, "Enter");
    await evaluateUntil(page, "the manager reopened", `!!document.querySelector("[data-t3ext-manager]")`);
    await page.evaluate(`[...document.querySelectorAll('[data-sidebar="menu-item"]:not([data-t3ext-nav]) button')][0].focus()`);
    assert.equal((await page.evaluate(FOCUS_STATE)).inside, false, "focus was pushed behind the overlay");
    await press(page, "Escape");
    focus = await page.evaluate(FOCUS_STATE);
    assert.deepEqual([focus.open, focus.nav], [false, true], "Escape closes the manager even with focus behind it");
    step("Escape closes the manager from inside and from behind it, and focus returns to the nav item that opened it");

    await page.evaluate(`document.querySelector('[aria-label="Use light mode"]').click()`);
    await evaluateUntil(page, "the light theme", `!document.documentElement.classList.contains("dark")`);
    await press(page, "Enter");
    await evaluateUntil(page, "the manager reopened", `document.querySelectorAll("[data-t3ext-manager] .t3ext-row").length === 6`);
    await sleep(300);
    const normal = await page.evaluate(LAYOUT_PROBLEMS);
    assert.deepEqual(normal.problems, [], `layout at ${normal.viewport}px`);
    await h.screenshot(page, path.join(SHOTS, "long-name-normal-light.png"));
    await page.send("Emulation.setDeviceMetricsOverride", { width: 500, height: await page.evaluate("innerHeight"), deviceScaleFactor: 0, mobile: false });
    await sleep(300);
    const narrow = await page.evaluate(LAYOUT_PROBLEMS);
    await h.screenshot(page, path.join(SHOTS, "long-name-500-light.png"));
    await page.send("Emulation.clearDeviceMetricsOverride");
    assert.equal(narrow.viewport, 500);
    assert.deepEqual(narrow.problems, [], "layout at 500px");
    step(`long names wrap without touching the controls at ${normal.viewport}px (row ${normal.scrollWidth}/${normal.clientWidth}) and 500px (row ${narrow.scrollWidth}/${narrow.clientWidth}); screenshots in ${SHOTS}`);
    await page.evaluate(`document.querySelector("[data-t3ext-manager] .t3ext-close").click()`);

    assert.equal(await page.evaluate("window.__t3extSample.ext.settings.open()"), true);
    await evaluateUntil(page, "the sample's settings panel", `document.querySelector('[data-t3ext-manager] [data-t3ext-settings="sample"] .sample-panel')?.textContent === "Sample settings"`);
    await press(page, "Escape");
    await evaluateUntil(page, "the extension list again", `!document.querySelector("[data-t3ext-settings]") && !!document.querySelector("[data-t3ext-manager] .t3ext-list")?.offsetParent`);
    await press(page, "Escape");
    assert.equal(await page.evaluate(`!!document.querySelector("[data-t3ext-manager]")`), false);
    step("ext.settings.open() opens the sample's panel in the manager; Escape goes back to the list, then closes it");

    const extensionsDirAgain = path.join(home, "extensions");
    for (const name of EXAMPLES) fs.symlinkSync(path.join(ROOT, "examples", name), path.join(extensionsDirAgain, name));
    await page.send("Runtime.enable");
    page.events.length = 0;
    await page.evaluate("location.reload()");
    await sleep(1000);
    await evaluateUntil(page, "the examples", `document.readyState === 'complete' && ${EXAMPLES.map(ran).join(" && ")}`);
    await page.evaluate('location.hash = "#/"');
    await sleep(3000);
    const exampleErrors = await page.evaluate(`window.t3ext.list().then((list) => Object.fromEntries(list.filter((e) => ${JSON.stringify(EXAMPLES)}.includes(e.id)).map((e) => [e.id, e.error])))`);
    assert.deepEqual(exampleErrors, Object.fromEntries(EXAMPLES.map((id) => [id, null])));
    const tags = ["[t3ext]", ...EXAMPLES.map((id) => `[${id}]`)];
    const logged = page.events
      .filter((event) => event.method === "Runtime.exceptionThrown" || (event.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(event.params.type)))
      .map((event) => event.params.exceptionDetails?.exception?.description ?? event.params.args?.map((arg) => arg.value ?? arg.description).join(" "))
      .map(String)
      .filter((text) => (tags.some((tag) => text.includes(tag)) || text.includes("t3ext/")) && !text.includes("a-throws"));
    assert.deepEqual(logged, [], "no example logged an error or a warning");
    const contract = await page.evaluate(`(() => {
      const { t3 } = window.__t3extSample.ext;
      const button = t3.filterButton();
      return { button: !!button, projects: button ? Array.isArray(t3.projects()) : null, filter: button ? !!t3.projectFilter() : null, rows: t3.threadRows().length };
    })()`);
    if (contract.button) assert.deepEqual([contract.projects, contract.filter], [true, true], "page.js finds T3's project catalog and filter from the filter button");
    step(`the ${EXAMPLES.length} examples load in the clone with no errors or warnings; page.js reads T3: ${JSON.stringify(contract)}`);
    const environments = await evaluateUntil(page, "the clone's own environment, connected", `(() => {
      const list = window.__t3extSample.ext.t3.environments.get();
      return list?.length === 1 && list[0].phase === "connected" && list;
    })()`);
    assert.equal(environments[0].disconnected, false);
    assert.deepEqual(await page.evaluate("window.t3HideOfflineThreads.disconnected"), []);
    step(`ext.t3.environments finds T3's atom registry from React and lists the clone's own environment: ${JSON.stringify(environments)}`);

    await checkWorkspaceDefault(page, dir, environments[0].environmentId);

    await page.evaluate(`window.t3ext.setEnabled("sample", false)`);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "extensions.json"), "utf8")), { disabled: ["sample"], config: {} });
    step("setEnabled('sample', false) persisted to extensions.json");
    await page.evaluate("location.reload()");
    await sleep(1000);
    await evaluateUntil(page, "the reloaded page with the manager", `document.readyState === 'complete' && ${ran("builtin:extension-manager")}`);
    assert.equal(await page.evaluate("window.__t3extSample === undefined"), true, "sample renderer.js no longer runs");
    assert.equal(await page.evaluate(`getComputedStyle(document.documentElement).getPropertyValue("--t3ext-sample").trim()`), "");
    step("after reload the disabled sample's renderer and style are gone, the manager still loads");

    page.close();
    console.log("# all e2e checks passed");
  } finally {
    const left = keep ? [] : await h.killUnder(dir);
    if (left.length) console.error(`# could not kill: ${left.join(", ")}`);
    if (!keep && left.length === 0) fs.rmSync(dir, { recursive: true, force: true });
    if (keep) console.log(`# kept running; clean up with: kill $(ps -axww -o pid=,comm= | grep -F '${dir}' | awk '{print $1}')`);
  }
}

main()
  .catch((error) => {
    console.error(`not ok - ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
