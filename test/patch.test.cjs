"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const asar = require("../src/asar.cjs");
const patch = require("../src/patch.cjs");

const BOOT = 'require("./compileCache.cjs");\nrequire("./main.cjs");\n';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3ext-patch-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "Fixture.app");
  const resources = path.join(app, "Contents", "Resources");
  fs.mkdirSync(resources, { recursive: true });
  const archive = path.join(resources, "app.asar");
  asar.build(archive, {
    "package.json": JSON.stringify({ name: "t3code", main: "./apps/desktop/dist-electron/boot.cjs" }),
    "apps/desktop/dist-electron/boot.cjs": BOOT,
    "apps/desktop/dist-electron/main.cjs": "module.exports = 1;\n",
    "big.bin": crypto.randomBytes(300_000),
  });
  return { root, app, archive, backup: path.join(resources, patch.BACKUP_NAME), home: path.join(root, "home") };
}

// The fixture has no binary to run once before patching; primeBundle has its own test below.
const apply = (app, hostEntry) => patch.apply(app, hostEntry, { prime: () => {} });
const sha = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const bootOf = (archive) => asar.readFile(archive, "apps/desktop/dist-electron/boot.cjs").toString("utf8");

test("apply adds the host line to the start file only, keeps the original, and restore puts it back byte for byte", (t) => {
  const { app, archive, backup } = fixture(t);
  const original = sha(archive);
  const big = asar.readFile(archive, "big.bin");
  assert.deepEqual(patch.inspect(app), { main: "apps/desktop/dist-electron/boot.cjs", patched: false, hostEntry: null, backup: false });

  assert.deepEqual(apply(app, "/repo/host/index.cjs"), { changed: true });
  assert.deepEqual(patch.inspect(app), { main: "apps/desktop/dist-electron/boot.cjs", patched: true, hostEntry: "/repo/host/index.cjs", backup: true });
  assert.equal(sha(backup), original, "the backup is the untouched original");
  assert.equal(bootOf(archive), patch.bootLines("/repo/host/index.cjs") + BOOT, "the host line comes first, then T3's own code");
  assert.ok(asar.readFile(archive, "big.bin").equals(big), "other files read back unchanged");
  assert.equal(asar.readFile(archive, "apps/desktop/dist-electron/main.cjs").toString(), "module.exports = 1;\n");
  assert.equal(fs.existsSync(`${archive}.t3ext-tmp`), false, "no temp file left");

  assert.deepEqual(apply(app, "/repo/host/index.cjs"), { changed: false }, "patching again for the same host changes nothing");

  assert.deepEqual(patch.restore(app), { changed: true });
  assert.equal(sha(archive), original);
  assert.equal(fs.existsSync(backup), false);
  assert.deepEqual(patch.restore(app), { changed: false }, "restoring an original archive changes nothing");
});

test("apply for another checkout patches from the original, so the host line is never doubled", (t) => {
  const { app, archive, backup } = fixture(t);
  const original = sha(archive);
  apply(app, "/old/host/index.cjs");
  assert.deepEqual(apply(app, '/new "quoted"/host/index.cjs'), { changed: true });
  assert.equal(bootOf(archive), patch.bootLines('/new "quoted"/host/index.cjs') + BOOT);
  assert.equal(patch.inspect(app).hostEntry, '/new "quoted"/host/index.cjs');
  assert.equal(sha(backup), original);
});

test("the patched start file runs the host first, and T3's code even when the host is missing", (t) => {
  const { root, app, archive } = fixture(t);
  const hostEntry = path.join(root, "host.cjs");
  fs.writeFileSync(hostEntry, "exports.start = () => { globalThis.order.push('host'); };\n");
  apply(app, hostEntry);
  const order = [];
  const fakeRequire = (id) => (id === hostEntry ? require(id) : order.push(id));
  globalThis.order = order;
  try {
    new Function("require", bootOf(archive))(fakeRequire);
    assert.deepEqual(order, ["host", "./compileCache.cjs", "./main.cjs"]);

    fs.rmSync(hostEntry);
    delete require.cache[hostEntry];
    order.length = 0;
    const errors = [];
    const consoleError = console.error;
    console.error = (...args) => errors.push(args);
    try {
      new Function("require", bootOf(archive))((id) => (id === hostEntry ? require(id) : order.push(id)));
    } finally {
      console.error = consoleError;
    }
    assert.deepEqual(order, ["./compileCache.cjs", "./main.cjs"], "T3 still starts");
    assert.match(String(errors[0]?.[0]), /\[t3ext\] the extension host did not start/);
  } finally {
    delete globalThis.order;
  }
});

test("a patched archive whose original is gone is refused, not patched twice", (t) => {
  const { app, backup } = fixture(t);
  apply(app, "/a/host/index.cjs");
  fs.rmSync(backup);
  assert.throws(() => apply(app, "/b/host/index.cjs"), /already patched, but the original .* is missing/);
  assert.throws(() => patch.restore(app), /is patched, but the original .* is missing/);
});

test("the unedited bundle runs once before its first edit only, and a failed run leaves it unedited", (t) => {
  const { app, archive } = fixture(t);
  const original = sha(archive);
  const primed = [];
  assert.throws(() => patch.apply(app, "/a/host/index.cjs", { prime: () => { primed.push(sha(archive)); throw new Error("held by macOS"); } }), /held by macOS/);
  assert.equal(sha(archive), original, "nothing was written");
  assert.equal(patch.inspect(app).backup, false);
  patch.apply(app, "/a/host/index.cjs", { prime: () => primed.push(sha(archive)) });
  patch.apply(app, "/b/host/index.cjs", { prime: () => primed.push("again") });
  assert.deepEqual(primed, [original, original], "primed while unedited, and not again to re-point an edited archive");
});

test("primeBundle runs the app's binary as Node, and refuses an app whose RunAsNode fuse is off", (t) => {
  const { root, app } = fixture(t);
  const { SENTINEL, frameworkBinary } = require("../src/fuses.cjs");
  const setRunAsNode = (bit) => {
    fs.mkdirSync(path.dirname(frameworkBinary(app)), { recursive: true });
    fs.writeFileSync(frameworkBinary(app), Buffer.concat([SENTINEL, Buffer.from([1, 1]), Buffer.from(bit)]));
  };
  fs.writeFileSync(path.join(app, "Contents", "Info.plist"), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Fixture</string></dict></plist>');
  const ran = path.join(root, "ran");
  fs.mkdirSync(path.join(app, "Contents", "MacOS"));
  fs.writeFileSync(path.join(app, "Contents", "MacOS", "Fixture"), `#!/bin/sh\necho "$ELECTRON_RUN_AS_NODE $*" > ${JSON.stringify(ran)}\n`, { mode: 0o755 });
  setRunAsNode("1");
  patch.primeBundle(app);
  assert.equal(fs.readFileSync(ran, "utf8"), "1 -e 0\n");
  fs.writeFileSync(path.join(app, "Contents", "MacOS", "Fixture"), "#!/bin/sh\nexit 7\n", { mode: 0o755 });
  assert.throws(() => patch.primeBundle(app), /did not run once unedited \(exit 7\)/);
  setRunAsNode("0");
  assert.throws(() => patch.primeBundle(app), /RunAsNode fuse off/);
});

test("an app without app.asar cannot be patched", (t) => {
  const { app, archive } = fixture(t);
  fs.rmSync(archive);
  assert.throws(() => apply(app, "/a/host/index.cjs"), /app\.asar does not exist/);
});

test("the opt-in list keeps one entry per app, and survives a missing or broken file", (t) => {
  const { app, home } = fixture(t);
  assert.equal(patch.optedIn(app, home), false);
  patch.setOptedIn(app, true, home);
  patch.setOptedIn(`${app}/`, true, home);
  assert.equal(patch.optedIn(app, home), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(patch.recordFile(home), "utf8")), { apps: [app] });
  patch.setOptedIn(app, false, home);
  assert.equal(patch.optedIn(app, home), false);
  fs.writeFileSync(patch.recordFile(home), "not json");
  assert.equal(patch.optedIn(app, home), false);
  patch.setOptedIn(app, true, home);
  assert.equal(patch.optedIn(app, home), true);
});
