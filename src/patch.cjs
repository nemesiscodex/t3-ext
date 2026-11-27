"use strict";

// The patch route, for T3 Code builds with the EnableNodeCliInspectArguments fuse off. It adds
// one line to the top of the file T3 starts from (package.json "main" inside
// Contents/Resources/app.asar), so T3 itself loads the host before its own code. The original
// archive is kept beside it as app.asar.t3ext-original, and `restore` puts it back.
// This works only while T3 also ships the EnableEmbeddedAsarIntegrityValidation and
// OnlyLoadAppFromAsar fuses off; with those on, Electron refuses an edited archive.
// Patching is opt-in, per app: the list of opted-in apps lives in patch.json (see recordFile).

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const asar = require("./asar.cjs");
const { readFuses } = require("./fuses.cjs");

const PRIME_TIMEOUT_MS = 120_000;

// macOS checks a downloaded app bundle the first time its code runs. If the bundle was edited
// before that, macOS says it "is damaged and can't be opened" and holds the start until someone
// answers. A bundle that already ran once unedited was not checked again when it started edited
// (seen on macOS 26.6, 27 Nov 2026). So before the first edit of a bundle (a new install or an
// update), run T3's binary once as Node, which runs its code without starting the app.
function primeBundle(app) {
  if (readFuses(app).fuses.RunAsNode !== "on") {
    throw new Error(`${app} has its RunAsNode fuse off, so t3ext cannot run it once before editing it, and macOS would then call the edited app damaged.`);
  }
  const executable = execFileSync("plutil", ["-extract", "CFBundleExecutable", "raw", path.join(app, "Contents", "Info.plist")], { encoding: "utf8" }).trim();
  try {
    execFileSync(path.join(app, "Contents", "MacOS", executable), ["-e", "0"], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "ignore", timeout: PRIME_TIMEOUT_MS });
  } catch (error) {
    throw new Error(`${app} did not run once unedited (${error.signal ?? `exit ${error.status ?? error.code}`}), so it was not patched. macOS may be showing a dialog about it.`);
  }
}

const BACKUP_NAME = "app.asar.t3ext-original";
const PATCH_LINE = /^\/\/ t3ext patch: loads the extension host from ("(?:[^"\\]|\\.)*")\./;

function files(app) {
  const dir = path.join(app, "Contents", "Resources");
  return { archive: path.join(dir, "app.asar"), backup: path.join(dir, BACKUP_NAME), tmp: path.join(dir, "app.asar.t3ext-tmp") };
}

function mainOf(archive) {
  const pkg = JSON.parse(asar.readFile(archive, "package.json").toString("utf8"));
  return path.posix.normalize(pkg.main || "index.js");
}

function bootLines(hostEntry) {
  return (
    `// t3ext patch: loads the extension host from ${JSON.stringify(hostEntry)}. "t3ext unpatch" restores T3's original app.asar.\n` +
    `try { require(${JSON.stringify(hostEntry)}).start(); } catch (error) { console.error("[t3ext] the extension host did not start", error); }\n`
  );
}

// { main, patched, hostEntry, backup }: the archive's start file, whether it carries the patch
// line, the host that line loads, and whether the original is kept beside it.
function inspect(app) {
  const { archive, backup } = files(app);
  if (!fs.existsSync(archive)) throw new Error(`${archive} does not exist, so this app cannot be patched`);
  const main = mainOf(archive);
  const found = asar.readFile(archive, main).toString("utf8").match(PATCH_LINE);
  return { main, patched: Boolean(found), hostEntry: found ? JSON.parse(found[1]) : null, backup: fs.existsSync(backup) };
}

function explain(error, app) {
  if (error.code !== "EPERM" && error.code !== "EACCES") return error;
  return new Error(
    `macOS did not let this process change ${app} (${error.code}). In System Settings > Privacy & Security > App Management, ` +
      "allow the app you ran t3ext from (your terminal, T3 Code+ or T3 Code), then try again.",
  );
}

// Patches the archive to load `hostEntry`. Already patched for that host: nothing changes.
// The patched archive is written beside the original and renamed over it, so T3 always finds a
// whole app.asar; a running T3 keeps the archive it opened. Result: { changed }.
// `prime` runs the unedited bundle once (see primeBundle); tests without a real binary replace it.
function apply(app, hostEntry, { prime = primeBundle } = {}) {
  const { archive, backup, tmp } = files(app);
  const state = inspect(app);
  if (state.patched && state.hostEntry === hostEntry) return { changed: false };
  if (state.patched && !state.backup) throw new Error(`${archive} is already patched, but the original ${backup} is missing. Reinstall T3 Code to get a clean copy.`);
  if (!state.patched) prime(app);
  const source = state.patched ? backup : archive;
  try {
    const main = mainOf(source);
    const content = Buffer.concat([Buffer.from(bootLines(hostEntry)), asar.readFile(source, main)]);
    asar.replaceFile(source, tmp, main, content);
    if (!asar.readFile(tmp, main).equals(content) || mainOf(tmp) !== main) throw new Error(`the patched ${tmp} did not read back`);
    if (!state.patched) {
      // A hard link keeps the original's inode as the backup; the rename below then swaps atomically.
      fs.rmSync(backup, { force: true });
      fs.linkSync(archive, backup);
    }
    fs.renameSync(tmp, archive);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw explain(error, app);
  }
  return { changed: true };
}

// Puts the original archive back. Not patched: removes a leftover backup. Result: { changed }.
function restore(app) {
  const { archive, backup } = files(app);
  const state = inspect(app);
  try {
    if (!state.patched) {
      fs.rmSync(backup, { force: true });
      return { changed: false };
    }
    if (!state.backup) throw new Error(`${archive} is patched, but the original ${backup} is missing. Reinstall T3 Code to get a clean copy.`);
    fs.renameSync(backup, archive);
  } catch (error) {
    throw explain(error, app);
  }
  return { changed: true };
}

function recordFile(home = os.homedir()) {
  return path.join(home, "Library", "Application Support", "t3ext", "patch.json");
}

function optedInApps(home) {
  try {
    const apps = JSON.parse(fs.readFileSync(recordFile(home), "utf8")).apps;
    return Array.isArray(apps) ? apps.filter((app) => typeof app === "string") : [];
  } catch {
    return [];
  }
}

function optedIn(app, home) {
  return optedInApps(home).includes(path.resolve(app));
}

function setOptedIn(app, on, home) {
  const apps = optedInApps(home).filter((entry) => entry !== path.resolve(app));
  if (on) apps.push(path.resolve(app));
  const file = recordFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ apps }, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

module.exports = { apply, restore, inspect, optedIn, setOptedIn, recordFile, files, bootLines, primeBundle, BACKUP_NAME };
