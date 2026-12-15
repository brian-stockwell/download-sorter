// Download Sorter desktop shell: tray icon, one window, and the bridge between
// the window and the engine. All sorting logic lives in src/engine.mjs.

import { app, BrowserWindow, Tray, Menu, nativeImage, nativeTheme, ipcMain, shell, Notification, dialog, safeStorage } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createEngine } from "./src/engine.mjs";
import { PRESETS, AI_MODELS } from "./src/config.mjs";
import { testKey } from "./src/ai.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ID = "com.downloadsorter.app";
const IS_MAC = process.platform === "darwin";
const IS_WIN = process.platform === "win32";
const IS_LINUX = process.platform === "linux";

// Test hooks: render a view to a PNG and quit, or run a packaged-app self check.
const SHOT = process.env.DLSORTER_SHOT;
const SELFTEST = process.env.DLSORTER_SELFTEST;
if (process.env.DLSORTER_THEME) nativeTheme.themeSource = process.env.DLSORTER_THEME;
if (process.env.DLSORTER_HOME) app.setPath("userData", process.env.DLSORTER_HOME);
if (IS_WIN) app.setAppUserModelId(APP_ID); // required for Windows notifications
// This is a small background utility with a plain window: drawing it without
// the graphics card avoids keeping a separate graphics process alive.
app.disableHardwareAcceleration();
// On a Mac this is a menu bar app: no Dock icon, no entry in the app switcher.
if (IS_MAC && !SHOT && !SELFTEST) app.dock?.hide();
app.commandLine.appendSwitch("in-process-gpu");

const HOME = app.getPath("userData");
const KEY_FILE = path.join(HOME, "api-key.bin");
const STARTED_HIDDEN = process.argv.includes("--hidden") || (IS_MAC && app.getLoginItemSettings().wasOpenedAtLogin);

let win = null;
let tray = null;
let engine = null;
let quitting = false;
let lastBatch = null; // { batch, moved } from the most recent "sort older files"
let resumeTimer = null;
const pickedFolders = new Set(); // folders chosen in the system folder picker this session
let lastTip = null;

// ---------- the user's own API key: encrypted by the OS keychain, never sent to the window ----------

const keyStore = {
  // On Linux with no keyring, Electron falls back to a fixed password ("basic_text"): that is not secure storage.
  available: () => safeStorage.isEncryptionAvailable() && !(IS_LINUX && safeStorage.getSelectedStorageBackend?.() === "basic_text"),
  has: () => fs.existsSync(KEY_FILE),
  get: async () => {
    try {
      return safeStorage.decryptString(fs.readFileSync(KEY_FILE));
    } catch {
      return null;
    }
  },
  set: (key) => {
    if (!keyStore.available()) return false;
    fs.mkdirSync(HOME, { recursive: true });
    fs.writeFileSync(KEY_FILE, safeStorage.encryptString(key), { mode: 0o600 });
    return true;
  },
  clear: () => fs.rmSync(KEY_FILE, { force: true }),
};

// ---------- start at login, per OS ----------

const autostartFile = path.join(os.homedir(), ".config", "autostart", "download-sorter.desktop");
const loginArgs = ["--hidden"];
const loginPath = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;

function getLogin() {
  if (IS_LINUX) return fs.existsSync(autostartFile);
  if (IS_WIN) {
    // executableWillLaunchAtLogin also reflects the user disabling it in Task Manager.
    const s = app.getLoginItemSettings({ path: loginPath, args: loginArgs });
    return s.executableWillLaunchAtLogin ?? s.openAtLogin;
  }
  return app.getLoginItemSettings().openAtLogin;
}

function setLogin(on) {
  if (!app.isPackaged) return; // never register a development build
  if (IS_LINUX) {
    if (!on) return fs.rmSync(autostartFile, { force: true });
    const exec = process.env.APPIMAGE || process.execPath; // an AppImage's execPath is a temporary mount
    fs.mkdirSync(path.dirname(autostartFile), { recursive: true });
    // Desktop-entry quoting: escape the shell-ish characters inside the quotes and double any "%".
    const quoted = exec.replace(/(["`$\\])/g, "\\$1").replace(/%/g, "%%");
    fs.writeFileSync(autostartFile, `[Desktop Entry]\nType=Application\nName=Download Sorter\nExec="${quoted}" --hidden\nX-GNOME-Autostart-enabled=true\n`);
  } else if (IS_WIN) {
    app.setLoginItemSettings({ openAtLogin: !!on, path: loginPath, args: loginArgs });
  } else {
    app.setLoginItemSettings({ openAtLogin: !!on });
  }
}

// ---------- window and tray ----------

function refresh() {
  if (win && !win.isDestroyed()) win.webContents.send("changed");
  if (tray) {
    const tip = !engine.getConfig().setupDone ? "Download Sorter (setup not finished)" : engine.getConfig().paused ? "Download Sorter (paused)" : "Download Sorter";
    if (tip !== lastTip) {
      lastTip = tip;
      tray.setToolTip(tip);
      // Linux only shows a menu that was set in advance; rebuild it only when it would differ,
      // because some desktops close an open menu when it is replaced.
      if (IS_LINUX) tray.setContextMenu(trayMenu());
    }
  }
}

function showWindow() {
  if (IS_MAC) app.focus({ steal: true }); // with no Dock icon, the app has to bring itself forward
  if (!win || win.isDestroyed()) return createWindow(); // shows itself when ready
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  win = new BrowserWindow({
    width: 520,
    height: 700,
    minWidth: 420,
    minHeight: 480,
    show: false,
    title: "Download Sorter",
    icon: IS_LINUX ? path.join(HERE, "assets", "icon.png") : undefined,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c1c1e" : "#f5f5f7",
    webPreferences: { preload: path.join(HERE, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  if (!IS_MAC) win.removeMenu();
  win.loadFile(path.join(HERE, "ui", "index.html"));
  // The window only ever shows this app's own page.
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  // Closing the window really closes it, which frees its memory. The app
  // keeps sorting from the tray and builds a fresh window when asked.
  win.on("closed", () => {
    win = null;
    backgroundNotice();
  });
  win.once("ready-to-show", () => {
    if (SHOT) return;
    win.show();
    if (IS_MAC) app.focus({ steal: true });
  });
  win.on("focus", () => engine.reconcile().catch(() => {}));
  // Windows does not send before-quit on shutdown or logout.
  win.on("session-end", () => { quitting = true; });
  if (SHOT) {
    win.webContents.once("did-finish-load", () =>
      setTimeout(async () => {
        if (process.env.DLSORTER_VIEW) await win.webContents.executeJavaScript(`window.__show(${JSON.stringify(process.env.DLSORTER_VIEW)})`);
        await new Promise((r) => setTimeout(r, 900));
        fs.writeFileSync(SHOT, (await win.webContents.capturePage()).toPNG());
        quitting = true;
        app.quit();
      }, 800),
    );
    win.showInactive();
  }
}

// Some Linux desktops (stock GNOME, Fedora) show no tray icons at all, so say
// once how to get the window back. Harmless where a tray icon is visible.
function backgroundNotice() {
  if (!IS_LINUX || quitting || SHOT || !Notification.isSupported()) return;
  const flag = path.join(HOME, "background-notice-shown");
  if (fs.existsSync(flag)) return;
  fs.writeFileSync(flag, "");
  const n = new Notification({ title: "Download Sorter is still running", body: "It keeps sorting in the background. Open Download Sorter again from your apps to see this window, or quit it from Settings." });
  liveNotifications.add(n);
  n.on("click", showWindow);
  n.on("close", () => liveNotifications.delete(n));
  n.show();
}

function trayMenu() {
  const paused = engine.status().paused;
  if (!engine.getConfig().setupDone) {
    return Menu.buildFromTemplate([{ label: "Finish setting up Download Sorter…", click: showWindow }, { type: "separator" }, { label: "Quit Download Sorter", click: quit }]);
  }
  return Menu.buildFromTemplate([
    { label: "Open Download Sorter", click: showWindow },
    paused ? { label: "Resume sorting", click: () => setPaused(false) } : { label: "Pause sorting", click: () => setPaused(true) },
    ...(paused ? [] : [{ label: "Pause for 1 hour", click: () => setPaused(true, 60) }]),
    { label: "Open sorted folder", click: openDest },
    { type: "separator" },
    { label: "Quit Download Sorter", click: quit },
  ]);
}

function buildTray() {
  let icon;
  if (IS_MAC) {
    icon = nativeImage.createFromPath(path.join(HERE, "assets", "trayTemplate.png"));
    icon.setTemplateImage(true);
  } else {
    icon = nativeImage.createFromPath(path.join(HERE, "assets", "tray.png"));
  }
  tray = new Tray(icon);
  if (IS_LINUX) {
    tray.setContextMenu(trayMenu());
    tray.on("click", showWindow);
  } else if (IS_WIN) {
    tray.on("click", showWindow); // Windows convention: left click opens, right click shows the menu
    tray.on("right-click", () => tray.popUpContextMenu(trayMenu()));
  } else {
    tray.on("click", () => tray.popUpContextMenu(trayMenu()));
    tray.on("right-click", () => tray.popUpContextMenu(trayMenu()));
  }
}

function setPaused(paused, minutes) {
  clearTimeout(resumeTimer);
  const until = paused && minutes ? Date.now() + minutes * 60_000 : null;
  engine.setPaused(paused, until);
  if (until) resumeTimer = setTimeout(() => setPaused(false), Math.min(minutes * 60_000, 2 ** 31 - 1));
  refresh();
}

// A timed pause is saved with the settings, so it still ends on time after a restart.
function resumeTimedPause() {
  const { paused, pausedUntil: until } = engine.getConfig();
  if (!paused || !until) return;
  if (until <= Date.now()) return setPaused(false);
  resumeTimer = setTimeout(() => setPaused(false), Math.min(until - Date.now(), 2 ** 31 - 1));
}

function openDest() {
  const { dest } = engine.getConfig();
  fs.mkdirSync(dest, { recursive: true });
  shell.openPath(dest);
}

function quit() {
  quitting = true;
  app.quit();
}

// ---------- notifications: one per burst, not one per file ----------

const liveNotifications = new Set(); // keeps click handlers alive until the toast closes
let burst = [];
let burstTimer = null;

function notifyFiled(entry) {
  const config = engine.getConfig();
  if (!config.notify || !Notification.isSupported() || engine.status().busy) return;
  burst.push(entry);
  clearTimeout(burstTimer);
  burstTimer = setTimeout(() => {
    const items = burst;
    burst = [];
    const one = items.length === 1;
    const body = !config.notifyNames
      ? `${items.length} file${one ? "" : "s"} filed`
      : one
        ? path.basename(items[0].to)
        : `${items.length} files, including ${path.basename(items[0].to)}`;
    const n = new Notification({ title: one ? `Filed in ${items[0].folder}` : "Downloads filed", body, silent: true });
    liveNotifications.add(n);
    n.on("click", () => (one ? shell.showItemInFolder(items[0].to) : showWindow()));
    n.on("close", () => liveNotifications.delete(n));
    n.show();
  }, 2500);
}

// ---------- the bridge the window talks through ----------

function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    // Only this app's own page may call in.
    const url = event.senderFrame?.url || "";
    if (!url.startsWith("file://") || !url.includes("/ui/index.html")) throw new Error("blocked");
    return fn(...args);
  });
}

function registerIpc() {
  handle("state", async () => ({
    ...engine.status(),
    hasKey: keyStore.has(),
    openAtLogin: getLogin(),
    canAutostart: app.isPackaged,
    platform: process.platform,
    homeDir: os.homedir(),
    lastBatch,
    pausedUntil: engine.getConfig().pausedUntil || null,
    version: app.getVersion(),
  }));
  handle("meta", () => ({
    presets: Object.fromEntries(Object.entries(PRESETS).map(([k, p]) => [k, { label: p.label, blurb: p.blurb, folders: p.folders }])),
    models: AI_MODELS,
    defaultSource: app.getPath("downloads"),
    defaultDest: path.join(os.homedir(), "Sorted"),
  }));
  handle("history", (query, limit) => engine.history({ query: String(query || ""), limit: Math.min(5000, Number(limit) || 50) }));
  handle("pause", (paused, minutes) => setPaused(!!paused, Number(minutes) || 0));
  handle("undo", (id) => engine.undo([String(id)]));
  handle("undoBatch", async (batch) => {
    const res = await engine.undoBatch(String(batch));
    if (lastBatch?.batch === batch) lastBatch = null;
    refresh();
    return res;
  });
  handle("undoAll", async () => {
    const res = await engine.undoEverything();
    lastBatch = null;
    return res;
  });
  handle("recat", (id, folder) => engine.recategorize(String(id), String(folder)));
  // The window asks by history id; it can never name an arbitrary path.
  handle("reveal", (id) => {
    const item = engine.history({ limit: 100000 }).items.find((m) => m.id === id);
    if (item?.exists) shell.showItemInFolder(item.to);
  });
  handle("openDest", openDest);
  handle("refile", () => engine.refileUnsure());
  handle("preview", () => engine.previewBacklog());
  handle("sortBacklog", async (names) => {
    const res = await engine.sortBacklog((Array.isArray(names) ? names : []).map(String));
    lastBatch = res.moved ? { batch: res.batch, moved: res.moved, failed: res.failed.length, skipped: res.skipped } : null;
    refresh();
    return res;
  });
  handle("saveConfig", (patch) => {
    patch = patch && typeof patch === "object" ? { ...patch } : {};
    // The window may only name folders the person actually chose in the system
    // folder picker (or the ones already in use). It can never point sorting at
    // an arbitrary path on its own.
    const current = engine.getConfig();
    for (const key of ["source", "dest"]) {
      if (patch[key] === undefined) continue;
      const ok = typeof patch[key] === "string" && (pickedFolders.has(patch[key]) || patch[key] === current[key]);
      if (!ok) return { error: "Please choose that folder with the Change button." };
    }
    const res = engine.saveConfig(patch);
    return res.error ? { error: res.error } : { ok: true, notes: res.notes };
  });
  handle("pickFolder", async (current) => {
    const res = await dialog.showOpenDialog(win, { properties: ["openDirectory", "createDirectory"], defaultPath: typeof current === "string" ? current : undefined });
    if (res.canceled) return null;
    pickedFolders.add(res.filePaths[0]);
    return res.filePaths[0];
  });
  // Write-only: the key can be saved, tested or removed from the window, never read back.
  handle("setKey", (key) => {
    const k = typeof key === "string" ? key.trim() : "";
    if (k.length < 20 || /\s/.test(k)) return false;
    const ok = keyStore.set(k);
    if (ok) engine.clearAiProblem();
    return ok;
  });
  handle("clearKey", () => {
    keyStore.clear();
    engine.clearAiProblem();
  });
  handle("testKey", async () => {
    const apiKey = await keyStore.get();
    // A saved key that can no longer be decrypted (the computer's keychain changed) is our problem, not Anthropic's.
    if (!apiKey) return keyStore.has() ? "unreadable" : "key";
    return testKey({ apiKey, model: engine.getConfig().ai.model });
  });
  // Asked only when the AI settings are on screen: checking can make the operating
  // system open its keychain, which people who never use AI should never see.
  handle("canStoreKey", () => keyStore.available());
  handle("setLogin", (on) => setLogin(!!on));
  handle("resetLearning", () => engine.resetLearning());
  handle("openPrivacy", () => {
    if (IS_MAC) shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders");
  });
  handle("quit", quit);
}

// ---------- start ----------

if (!SHOT && !SELFTEST && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", showWindow);
  app.on("activate", showWindow);
  app.on("before-quit", () => { quitting = true; });
  app.on("window-all-closed", () => {});

  app.whenReady().then(async () => {
    const firstLaunch = !fs.existsSync(path.join(HOME, "config.json"));
    // The real Downloads folder may be relocated or have a localized name; it pre-fills setup.
    engine = createEngine({ home: HOME, getApiKey: keyStore.get, defaults: { source: app.getPath("downloads") }, neverTouch: [process.env.APPIMAGE, process.env.PORTABLE_EXECUTABLE_FILE] });

    if (SELFTEST) {
      // Proves the PDF reader works from inside the packaged app.
      const { extractText } = await import("./src/extract.mjs");
      const text = await extractText(SELFTEST, "pdf");
      console.log(`SELFTEST pdf chars=${text.length} sample=${JSON.stringify(text.slice(0, 40))}`);
      return app.exit(text.length > 0 ? 0 : 1);
    }

    // Keep the Linux start-at-login entry pointing at wherever the AppImage lives now.
    if (IS_LINUX && app.isPackaged && getLogin()) setLogin(true);
    registerIpc();
    if (SHOT) return createWindow();
    buildTray();
    engine.start((event) => {
      if (event.type === "filed") notifyFiled(event.entry);
      refresh();
    });
    // Started at login: stay in the tray with no window at all until the user asks for one.
    // Unfinished setup always shows the window: otherwise the app would sit in the tray doing nothing.
    if (!STARTED_HIDDEN || firstLaunch || !engine.getConfig().setupDone) createWindow();
    resumeTimedPause();
  });
}
