// Electron shell: runs the workspace server as a child process and shows it in a window with a tray icon.
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, shell, Tray } from "electron";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMode, serverArguments, signInStatus } from "../orchestra-launch.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const icons = join(root, "src/desktop/icons");
const appIcon = nativeImage.createFromPath(join(icons, "orchestra.png"));
const trayIcon = nativeImage.createFromPath(join(icons, "tray.png"));
const trayAlertIcon = nativeImage.createFromPath(join(icons, "tray-alert.png"));

let window;
let tray;
let server;
let origin;
let quitting = false;
// Ctrl+C in the launching terminal reaches the server through the process group, so it is already stopping.
let serverInterrupted = false;
let attention = { primed: false, notified: undefined, notification: undefined };

function log(message) {
  console.log(`[desktop] ${message}`);
}

function showWindow() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function quit() {
  quitting = true;
  app.quit();
}

/** Launch arguments after the executable (and, from source, the app folder): `<mode> [path | --project ID=path ...]`. */
function commandLineLaunch() {
  const args = process.argv.slice(1).filter((arg) => arg !== "--desktop");
  // Chromium switches such as --no-sandbox come first, then (from source) the app folder; the launch starts at the mode.
  let start = args.findIndex((arg) => !arg.startsWith("-"));
  if (process.defaultApp && start >= 0) start = args.findIndex((arg, index) => index > start && !arg.startsWith("-"));
  if (start < 0 || !isMode(args[start])) return undefined;
  return { mode: args[start], args: args.slice(start + 1), cwd: process.cwd() };
}

const savedLaunchPath = () => join(app.getPath("userData"), "launch.json");

function savedLaunch() {
  try {
    const launch = JSON.parse(readFileSync(savedLaunchPath(), "utf8"));
    if (isMode(launch.mode) && Array.isArray(launch.args) && launch.args.every((arg) => typeof arg === "string") &&
        typeof launch.cwd === "string") return launch;
  } catch {}
  return undefined;
}

function saveLaunch(launch) {
  try {
    writeFileSync(savedLaunchPath(), JSON.stringify(launch, null, 2));
  } catch (error) {
    log(`could not save the launch configuration: ${error.message}`);
  }
}

/** First start from the app menu: ask for the engine and the folders with native dialogs. */
async function askLaunch() {
  const { response } = await dialog.showMessageBox({
    type: "question",
    title: "Orchestra",
    message: "Which engine should this workspace use?",
    detail: "Codex uses your ChatGPT sign-in. Claude uses your Claude Code sign-in.",
    buttons: ["Codex", "Claude", "Cancel"],
    defaultId: 0,
    cancelId: 2,
    icon: appIcon,
  });
  if (response === 2) return undefined;
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: "Choose project folders",
    buttonLabel: "Open",
    properties: ["openDirectory", "multiSelections", "createDirectory"],
  });
  if (canceled || !filePaths.length) return undefined;
  const mode = response === 0 ? "codex" : "claude";
  if (filePaths.length === 1) return { mode, args: [filePaths[0]], cwd: filePaths[0] };
  const used = new Set();
  const args = filePaths.flatMap((path) => {
    const base = basename(path).replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^[^a-zA-Z0-9]+/, "") || "project";
    let id = base;
    for (let suffix = 2; used.has(id); suffix++) id = `${base}-${suffix}`;
    used.add(id);
    return ["--project", `${id}=${path}`];
  });
  return { mode, args, cwd: filePaths[0] };
}

/** An app started from the desktop menu gets a minimal PATH; read the login shell's so `codex` and `claude` are found. */
function adoptLoginShellPath() {
  if (process.platform === "win32" || process.stdout.isTTY || !process.env.SHELL) return;
  const marker = "__ORCHESTRA_PATH__";
  const result = spawnSync(process.env.SHELL, ["-ilc", `printf '${marker}%s${marker}' "$PATH"`], { encoding: "utf8", timeout: 5000 });
  const path = result.stdout?.split(marker)[1];
  if (path) process.env.PATH = path;
}

async function checkSignIn(engine, provider) {
  if (engine === "demo" || process.env.ORCHESTRA_SIGNIN_CHECKED) return true;
  const status = signInStatus(engine, provider);
  if (status.skipped) log(status.skipped);
  if (status.signedIn) return true;
  await dialog.showMessageBox({
    type: "warning",
    title: "Orchestra",
    message: status.message,
    detail: `Run this command in a terminal, then open Orchestra again:\n\n${[status.binary, ...status.login].join(" ")}`,
    buttons: ["Quit"],
    icon: appIcon,
  });
  return false;
}

/** Starts the workspace server with Electron's own Node runtime and resolves with the address it prints. */
function startServer(serverArgs, cwd) {
  return new Promise((resolveAddress, reject) => {
    const output = [];
    server = spawn(process.execPath, [join(root, "src/workspace-server.ts"), ...serverArgs], {
      cwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const record = (stream) => (chunk) => {
      stream.write(chunk);
      output.push(chunk.toString());
      if (output.length > 40) output.shift();
      const address = /available at (http:\/\/127\.0\.0\.1:\d+)/.exec(chunk.toString())?.[1];
      if (address) resolveAddress(address);
    };
    server.stdout.on("data", record(process.stdout));
    server.stderr.on("data", record(process.stderr));
    server.on("error", reject);
    server.on("exit", (code, signal) => {
      server = undefined;
      const detail = output.join("").trim().split("\n").slice(-8).join("\n");
      reject(new Error(detail || `The server exited (${signal ?? code}).`));
      if (!quitting && origin) {
        dialog.showErrorBox("Orchestra stopped", detail || "The Orchestra server stopped unexpectedly.");
        quit();
      }
    });
  });
}

function stopServer() {
  if (!server) return Promise.resolve();
  const child = server;
  return new Promise((resolveStop) => {
    const force = setTimeout(() => child.kill("SIGKILL"), 10_000);
    child.once("exit", () => {
      clearTimeout(force);
      resolveStop();
    });
    if (!serverInterrupted) child.kill("SIGTERM");
  });
}

function openExternal(url) {
  try {
    if (["http:", "https:", "mailto:"].includes(new URL(url).protocol)) void shell.openExternal(url);
  } catch {}
}

function createWindow() {
  window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: "Orchestra",
    icon: appIcon,
    backgroundColor: "#101112",
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(root, "src/desktop/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.once("ready-to-show", () => window.show());
  // Closing the window keeps the workspace running in the tray; Quit stops it.
  window.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (new URL(url).origin === origin) return;
    event.preventDefault();
    openExternal(url);
  });
  window.webContents.on("did-start-loading", () => { attention.primed = false; });
  window.webContents.session.setPermissionRequestHandler((_contents, permission, allow) => allow(permission === "clipboard-sanitized-write"));
  void window.loadURL(origin);
}

function createTray() {
  tray = new Tray(trayIcon);
  tray.setToolTip("Orchestra");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Show Orchestra", click: showWindow },
    { type: "separator" },
    { label: "Quit", click: quit },
  ]));
  tray.on("click", showWindow);
}

function createMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "Orchestra", submenu: [
      ...(process.platform === "darwin" ? [{ role: "about" }, { type: "separator" }, { role: "hide" }, { type: "separator" }] : []),
      { label: "Close Window", accelerator: "CmdOrCtrl+W", click: () => window?.hide() },
      { label: "Quit Orchestra", accelerator: "CmdOrCtrl+Q", click: quit },
    ] },
    { role: "editMenu" },
    { role: "viewMenu" },
  ]));
}

/** The page reports how many tasks have unseen alerts and the newest one; mirror it in the badge, tray and notifications. */
function setAttention(count, latest) {
  app.setBadgeCount(count);
  tray?.setImage(count ? trayAlertIcon : trayIcon);
  tray?.setToolTip(count ? `Orchestra: ${count} ${count === 1 ? "task needs" : "tasks need"} attention` : "Orchestra");
  const fresh = latest && latest.id !== attention.notified;
  attention.notified = latest?.id;
  // Alerts already unseen when the page loads were counted before; only new ones notify, and only while the window is not in use.
  if (!attention.primed) {
    attention.primed = true;
    return;
  }
  if (!fresh || window.isFocused() || !Notification.isSupported()) return;
  const notification = new Notification({ title: latest.title, body: latest.body, icon: appIcon });
  notification.on("click", () => {
    showWindow();
    window.webContents.send("orchestra:open-agent", latest.agentId, latest.messageId);
  });
  notification.show();
  // Keep a reference so the click handler is not garbage collected.
  attention.notification = notification;
}

function text(value, limit) {
  return typeof value === "string" ? value.slice(0, limit) : undefined;
}

ipcMain.on("orchestra:attention", (event, count, latest) => {
  if (event.sender !== window?.webContents || new URL(event.senderFrame?.url ?? "about:blank").origin !== origin) return;
  if (!Number.isSafeInteger(count) || count < 0) return;
  const valid = latest && typeof latest === "object" && text(latest.id, 200) && text(latest.agentId, 200);
  setAttention(count, valid ? {
    id: text(latest.id, 200),
    agentId: text(latest.agentId, 200),
    messageId: text(latest.messageId, 200),
    title: text(latest.title, 200) || "Orchestra",
    body: text(latest.body, 500) ?? "",
  } : undefined);
});

async function start() {
  const fromCommandLine = commandLineLaunch();
  if (!fromCommandLine) adoptLoginShellPath();
  const launch = fromCommandLine ?? savedLaunch() ?? await askLaunch();
  if (!launch) return quit();
  let options;
  try {
    options = serverArguments(launch.mode, launch.args);
    if (!(await checkSignIn(options.engine, options.provider))) return quit();
  } catch (error) {
    dialog.showErrorBox("Orchestra could not start", error.message);
    return quit();
  }
  // Relative paths from the command line are kept relative to the folder Orchestra was launched from.
  const cwd = resolve(launch.cwd);
  try {
    origin = await startServer(options.serverArgs, cwd);
  } catch (error) {
    // A saved configuration that no longer starts (for example a moved folder) is asked again next time.
    if (!fromCommandLine) saveLaunch({});
    dialog.showErrorBox("Orchestra could not start", error.message);
    return quit();
  }
  saveLaunch({ mode: launch.mode, args: launch.args, cwd });
  log(`window loads ${origin}`);
  createMenu();
  createTray();
  createWindow();
}

if (!app.requestSingleInstanceLock()) {
  console.log("Orchestra is already open; showing its window.");
  app.exit(0);
} else {
  app.on("second-instance", showWindow);
  app.on("activate", showWindow);
  // Hidden windows keep the app alive; only Quit ends it.
  app.on("window-all-closed", () => {});
  app.on("before-quit", (event) => {
    quitting = true;
    if (!server) return;
    event.preventDefault();
    log("stopping the server");
    void stopServer().then(() => app.quit());
  });
  process.on("SIGINT", () => {
    serverInterrupted = true;
    quit();
  });
  process.on("SIGTERM", quit);
  void app.whenReady().then(start).catch((error) => {
    dialog.showErrorBox("Orchestra could not start", error instanceof Error ? error.message : String(error));
    quit();
  });
}
