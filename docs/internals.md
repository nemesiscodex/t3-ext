# Internals

This page is for people who want to change the launcher or the host, or who want to know exactly what happens to T3 Code. The [README](../README.md) has the short version.

## What `launch` and `attach` do

`t3ext launch` (what T3 Code+ runs) and `t3ext attach` first check which of these states T3 Code is in, and act on it:

| T3 Code is | `launch` | `attach` |
| --- | --- | --- |
| not running | starts it with `--inspect-brk` and loads the host before T3's own code | does nothing (with `--wait <ms>`, first waits that long for T3 to start) |
| still starting | waits until macOS reports it finished launching, then checks again | same |
| running without the host | sends `SIGUSR1`, loads the host over the inspector on port 9229, then brings T3 to the front | the same, but never brings T3 to the front |
| running with the host | brings it to the front | does nothing |

Both commands hold a per-app lock while they act, so two launches at once start or attach only once. `launch` brings T3 Code to the front whenever it is running when `launch` ends, even after a failure.

## Starting T3 Code

The launcher runs `open -a "<T3 Code app>" --args --inspect-brk=127.0.0.1:<random port>`. T3 Code then starts paused, before its own code runs. The launcher connects to the Node inspector on that port and calls `require("<this repo>/host/index.cjs").start()` inside T3's main process. Then it lets T3 continue and closes the inspector.

The launcher starts T3 through LaunchServices (`open`), not as its own child process. So T3 stays its own "responsible process" for macOS privacy prompts, and its existing microphone, camera and file permissions keep applying.

## What was tried first

- **Patching `app.asar`.** Any edit inside the bundle breaks its code signature, and macOS refuses to open an app edited before its first run ("is damaged and can't be opened"). An app that already ran does open; that became [the patch route](#the-patch-route) once T3 turned the inspect fuse off.
- **Re-signing the patched app.** The app uses entitlements and a provisioning profile tied to the T3 team. Without them, passkeys, keychain access and auto-update break.
- **`NODE_OPTIONS=--require`.** Electron ignores most `NODE_OPTIONS` in packaged apps.
- **A `Resources/app` folder next to `app.asar`.** Electron 44 looks for `app.asar` first, so the folder is never loaded.

The inspector route needs no bundle edit, so updates and the signature stay intact.

## Attaching to a running T3 Code

T3 Code also starts without the launcher, from the Dock, Spotlight or a `t3code://` link, and when it restarts itself after an auto-update. For these, `t3ext attach` waits until macOS reports that T3 finished launching, because a `SIGUSR1` that arrives before Node installs its handler quits T3. Then it sends `SIGUSR1` to T3's main process. Node opens its inspector on `127.0.0.1:9229`. The launcher checks that the inspector belongs to that pid, calls `require("<this repo>/host/index.cjs").start()` through `Runtime.evaluate`, and closes the inspector again. The host then:

- reloads every open T3 Code window, so the preload adds `window.t3ext` and each extension's `style.css` and `renderer.js` load;
- sets T3's current application menu again, so the **Extensions** menu appears;
- runs the `main.js` of each enabled extension.

Attaching late has costs. Each open window reloads once. `main.js` runs after T3's own startup, not before it. The port is always 9229, because Node offers no other port for `SIGUSR1`. The inspector listens on it for about a second. If another program holds port 9229, attach stops with a message that names the program, and T3 keeps running without extensions.

## Knowing whether the host is loaded

Starting the host a second time does nothing, and the launcher checks for the host before it signals. The host listens on a Unix socket named after T3's pid (`t3ext-host-<pid>.sock` in your user temp folder) and answers with that pid. Only a live process can answer, so a socket left behind by a crashed T3 whose pid a new T3 reuses reads as "no host".

## The fuse

Both routes need the `EnableNodeCliInspectArguments` [Electron fuse](https://www.electronjs.org/docs/latest/tutorial/fuses). T3 Code shipped it on until 25 Nov 2026 ([pingdotgg/t3code#43039](https://github.com/pingdotgg/t3code/pull/43039)). `launch` and `attach` read the fuse from the app's Electron Framework binary first, every time. If it is off, neither `--inspect-brk` nor `SIGUSR1` would open the inspector, and a `SIGUSR1` that T3 does not handle quits it. So they use the patch route below when the app is opted in to it. Otherwise they stop with a message that names `t3ext patch`, and `launch` opens T3 Code normally, without extensions. `t3ext status` shows the fuse.

## The patch route

`src/patch.cjs`, for builds with the inspect fuse off. `t3ext patch` adds the app's path to `~/Library/Application Support/t3ext/patch.json`; `unpatch` removes it. Only apps in that list are ever edited, and only while their inspect fuse is off.

**The edit.** Electron starts the `main` of `Contents/Resources/app.asar`'s `package.json` (T3: `apps/desktop/dist-electron/boot.cjs`, two `require` lines). The patch prepends a comment naming the host and a `try { require("<this repo>/host/index.cjs").start() } catch …` line, so a missing checkout logs an error and T3 still starts. `src/asar.cjs` writes the new content after the archive's existing data and points that one header entry at it. Every other file keeps its bytes and offset, so `app.asar.unpacked` stays valid. When the archive has an `integrity` entry for the file, it is recomputed, though Electron checks it only with `EnableEmbeddedAsarIntegrityValidation` on.

**Writing it.** The patched archive goes to `app.asar.t3ext-tmp` and is read back. The original is hard-linked to `app.asar.t3ext-original`, and the temp file is renamed over `app.asar`, so the swap is atomic and a running T3 keeps the archive it opened. Patching for another checkout starts from the original, so the line is never doubled. `unpatch` renames the original back. `EPERM` or `EACCES` (macOS App Management) gets a message that says which permission to grant.

**Running it once first.** macOS checks a downloaded bundle (one with `com.apple.provenance`) the first time its code runs. If the bundle was edited before then, it shows "is damaged and can't be opened" and holds the process at `_dyld_start` until someone answers. A bundle that already ran unedited started fine after the edit, both as Node and as the app (macOS 26.6, 27 Nov 2026). So before the first edit of a bundle, `apply` runs its binary with `ELECTRON_RUN_AS_NODE=1 -e 0`. That needs the `RunAsNode` fuse on; with it off, `apply` refuses. A new version from an update is a new bundle, so it runs once again before it is edited.

**Routes in `launch` and `attach`.** With the fuse off and the app opted in, they patch (if not patched for this checkout already), then act on T3's state:

| T3 Code is | `launch` | `attach` |
| --- | --- | --- |
| not running | opens it, and waits until its host answers | does nothing |
| still starting | waits until macOS reports it finished launching, then checks again | same |
| running without the host | gives the host 3 s to answer, then fails: `restart-needed` (exit 3) when T3 started before `app.asar` was last written, else `host-failed` | same |
| running with the host | brings it to the front | does nothing |

"Started before" compares the process's elapsed time from `ps` (whole seconds, so a second of doubt counts as before) with the archive's modification time. The LaunchAgent and T3 Code+ show their own notification for exit 3: quit T3 Code and open it again.

The tests check the edit on a real clone (`test/e2e-patch.cjs`). Passkeys, keychain items, microphone and camera permissions, and T3's own auto-update on a patched app have not been tested.

## What the host does inside T3

`host/index.cjs` runs in T3's main process and uses ordinary Electron APIs:

- registers `host/preload.cjs` on the default session, which exposes `window.t3ext` to `t3code://` pages;
- inserts each enabled extension's `style.css` with `webContents.insertCSS` and runs its `renderer.js` with `executeJavaScript`, in every T3 window, each time its page reaches `dom-ready`. First it runs `host/page.js` there. Then each `renderer.js` runs inside a function that `page.js` calls with `extensionId` (the folder name) and `ext`, once per page. `page.js` catches what a `renderer.js` throws while it loads and returns the message, and the host records it as that extension's error;
- wraps `Menu.setApplicationMenu` so every menu T3 sets gets an **Extensions** menu;
- answers the `t3ext:*` IPC calls behind `window.t3ext`, and refuses them from any page that is not `t3code://`. `t3ext:invoke` passes its arguments, after the extension id, to the function that extension's `main.js` last gave `handle`, and answers with its result; with no such function, it throws;
- after a `t3ext:setConfig`, sends `t3ext:config` with the id and the saved value to every `t3code://` page, the sender included. The preload passes it on to `onConfigChange` listeners without the IPC event;
- `require`s each enabled extension's `main.js`, and calls its exported function with `{ id, dir, electron, handle }`.

`host/registry.cjs` reads the extension folders and `~/.t3/extensions.json`, which holds `{ "disabled": [ids], "config": { id: value } }`. A file that is missing or not JSON reads as nothing disabled and no config. Every write keeps both keys, and removing an extension drops its id from both. The built-in extension manager in `host/builtin/extension-manager` is an ordinary extension that uses `window.t3ext`, plus `ext.manager`, which only it gets: it reads the settings panels other extensions register and serves `ext.settings.open()`. **Extensions > Manage Extensions…** calls the same opener through `page.js`.

`host/page.js` is the only code that knows T3's page structure and React internals: the filter button, the project catalog in its memo cache, the filter store, the thread rows and their props, the hash route, and the WebSocket messages with T3's rules for a thread's status. It hooks `WebSocket.prototype.send` and the `MessageEvent` `data` getter once per page, the first time an extension subscribes to thread updates or calls `ext.t3.request`. For `ext.t3.request`, the send hook remembers each socket that sends an effect RPC message (T3 pings every few seconds). `page.js` asks each such socket for `server.getConfig` to learn its environment, and asks again only while it gets no answer. It then sends the request there with an id far above T3's own counter. T3's RPC client ignores an `Exit` or `Chunk` for an id it never used. It does not ignore a connection-level `Defect`: that fails every request T3 has open on the socket. effect's RPC server can answer a tag it does not know that way. T3's server instead fails only that request (checked on 0.1.11-nightly.20261118), and `page.js` handles both: it rejects with `unknownTag` and never sends that tag to that environment again. It refuses subscription tags, whose streams would wait for acknowledgements that never come, and sends an `Interrupt` when a request times out. A socket that closes fails its open requests at once. The `data` hook joins a reply the server split into parts, which it does for frames over 48 KB (`socketFrameParts.ts` in T3's shared package). The preload cannot share code with the host, because T3's windows are sandboxed, so the IPC channel names are written in both `host/index.cjs` and `host/preload.cjs`.

## The launcher app

`t3ext install-launcher` builds `~/Applications/T3 Code+.app` with T3's icon, and signs it ad hoc. It refers to this repository by absolute path, so keep the checkout where it is.

T3 Code+ runs the launcher with T3's own binary in Node mode (`ELECTRON_RUN_AS_NODE=1`), so it does not depend on the Node.js in your shell. If that fails, it falls back to the `node` you ran `install-launcher` with. Launcher output goes to `~/Library/Logs/t3ext.log`. On failure you get a notification.

## The LaunchAgent

`t3ext install-agent` writes `~/Library/LaunchAgents/dev.t3ext.reattach.plist` and loads it with `launchctl bootstrap gui/$UID`. The agent watches T3's `Contents/Info.plist`, which an update replaces. When the file changes, the agent runs `t3ext attach --wait 120000`. That waits up to two minutes for T3 to start again, then attaches. Within those two minutes it also keeps waiting if T3 quits and starts again, and retries while the update is still replacing files. If T3 does not start in that time (for example, it updated while closed), the agent exits quietly. It never brings T3 to the front, and it does nothing when the host is already loaded.

It runs on T3's own binary as Node, like T3 Code+. While an update is still replacing the app, it retries for about 30 seconds, then uses the `node` you ran `install-agent` with. Both first read T3's `RunAsNode` fuse with that `node`: with the fuse off, T3's binary would start the T3 app instead of Node, so they skip it. Output goes to `~/Library/Logs/t3ext.log`. You get a notification only when attaching fails.

The tests check the plist and run the agent's command by hand. A real launchd trigger on a real update has not been tested. The agent does not react to a start from the Dock, Spotlight or a link.

## Source map

| Path | What it does |
| --- | --- |
| `bin/t3ext.cjs` | The command line: argument parsing and `status` |
| `src/launcher.cjs` | `launch` and `attach`: app state, lock, `open`, `SIGUSR1` |
| `src/cdp.cjs` | A small Chrome DevTools Protocol client for the Node inspector |
| `src/fuses.cjs` | Reads Electron fuses from the app's framework binary |
| `src/patch.cjs` | The patch route: edits and restores `app.asar`, and the opt-in list |
| `src/asar.cjs` | Reads an asar archive, and writes a copy with one file replaced |
| `src/launcher-app.cjs` | Builds T3 Code+.app |
| `src/agent.cjs` | Writes, loads and removes the LaunchAgent |
| `src/pick-node.cjs` | Chooses T3's binary or your `node` to run the launcher |
| `host/index.cjs` | The extension host that runs inside T3 |
| `host/registry.cjs` | Extension folders, enabled state and config |
| `host/presence.cjs` | The per-pid socket that tells the launcher the host is loaded |
| `host/preload.cjs` | Exposes `window.t3ext` |
| `host/page.js` | Runs in each T3 window: each extension's `ext`, and the one place that reads T3's page |

## Tests

```sh
npm test       # unit tests: registry, CLI, LaunchAgent plist, fuse reader, asar patching, host presence, page.js (`ext.t3.request` included), the Thread Tree and Hide Offline Threads examples, launch race and the patch route (start a fake app)
npm run e2e    # clones the installed app into a temp dir and drives it over CDP: test/e2e.cjs, test/e2e-attach.cjs, then test/e2e-patch.cjs
```

The end-to-end tests never touch the installed app. Each makes an APFS clone of the app in a temp directory, isolated with its own `HOME` and `T3CODE_HOME`. They use the first T3 Code installed, or `T3EXT_E2E_APP`. `test/e2e.cjs` and `test/e2e-attach.cjs` need the inspect fuse on: when the app ships it off, they turn it on in the clone and sign the clone ad hoc, which drops T3's entitlements (the clones use `--use-mock-keychain`). `test/e2e-patch.cjs` does the opposite when needed, then runs `patch`, `launch`, an update (the original archive back) with `attach` exiting 3, a start like the Dock's, and `unpatch`, which leaves a valid signature. `test/e2e.cjs` opens the clone through a T3 Code+ built in the temp directory, and checks the sample extension in `test/fixtures/sample` (its `ext` config and settings panel included), a `renderer.js` that throws, the menu, the manager and the settings item, then loads the seven examples and checks that none reports an error, and that `ext.t3.environments` lists the clone's own environment as connected. It then adds a git project to the clone through `ext.t3.request`, opens a new thread in it, and clicks Workspace Default's pin with real mouse events, checking the setting on the server, then clicks it again to remove it. It also calls the sample's `main.js` through `ext.main.invoke` and the real preload. The clone starts with no projects, so the sidebar checks of `page.js` run before that project exists and do not show them finding anything. `test/e2e-attach.cjs` opens the clone without the launcher, then checks `attach` (including with port 9229 taken), a second `attach`, `launch`, `status`, and the LaunchAgent's command waiting for the clone to start. When they finish, they kill every process running from the temp directory. `test/e2e.cjs` rewrites `docs/*.png`.
