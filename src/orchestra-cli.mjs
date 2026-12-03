#!/usr/bin/env node
// orchestra [codex | claude | codex:<provider> | demo] [path | --project ID=path ...] [--desktop]
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { isMode, serverArguments, signInStatus } from "./orchestra-launch.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const usage = `Usage:
  orchestra codex  [path ... | --project ID=path ...] Codex with your ChatGPT sign-in
  orchestra claude [path ... | --project ID=path ...] Claude Code with your Claude sign-in
  orchestra codex:<provider> [path ...]             Codex with a provider from ~/.codex/config.toml
  orchestra demo                                    Simulated workspace, no sign-in needed

Add --desktop to open the workspace in the Orchestra desktop window instead of the browser.
\`orchestra --desktop\` alone reopens the last desktop workspace, or asks for one.
Without a path, Orchestra opens the current folder. A folder may be one repository or hold several.
Codex starts on port 4317 and Claude on 4327; each moves to the next free port.`;

async function confirm(question) {
  if (!process.stdin.isTTY) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return !/^n/i.test((await prompt.question(`${question} [Y/n] `)).trim());
  } finally {
    prompt.close();
  }
}

/** Checks the sign-in and offers to run the login flow, so a launch never ends in a signed-out workspace. */
async function ensureSignedIn(engine, provider) {
  const status = signInStatus(engine, provider);
  if (status.skipped) console.log(status.skipped);
  if (status.signedIn) return;
  const command = [status.binary, ...status.login].join(" ");
  console.log(status.message);
  if (!(await confirm("Sign in now?"))) throw new Error(`Run \`${command}\`, then launch again.`);
  if (spawnSync(status.binary, status.login, { stdio: "inherit" }).status !== 0) {
    throw new Error(`${engine === "claude" ? "Claude" : "Codex"} sign-in did not finish.`);
  }
}

function electronBinary() {
  try {
    return createRequire(import.meta.url)("electron");
  } catch {
    throw new Error("The desktop app needs Electron. Run `npm ci` in the Orchestra repository.");
  }
}

/**
 * Chromium's sandbox needs unprivileged user namespaces or a root-owned helper. Ubuntu 24.04 and later restrict the
 * former, so an Electron installed by npm aborts at startup until its helper is set up.
 */
function chromiumSwitches(electron) {
  if (process.platform !== "linux") return [];
  if (process.env.ORCHESTRA_DESKTOP_NO_SANDBOX === "1") return ["--no-sandbox"];
  const setting = (path) => { try { return readFileSync(path, "utf8").trim(); } catch { return undefined; } };
  const restricted = setting("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") === "1" ||
    setting("/proc/sys/kernel/unprivileged_userns_clone") === "0";
  if (!restricted) return [];
  const helper = join(dirname(electron), "chrome-sandbox");
  try {
    const { uid, mode } = statSync(helper);
    if (uid === 0 && mode & 0o4000) return [];
  } catch {}
  throw new Error(`This system restricts the sandbox Electron uses. Give its helper root ownership once:
  sudo chown root:root ${helper} && sudo chmod 4755 ${helper}
or set ORCHESTRA_DESKTOP_NO_SANDBOX=1 to open the window without Chromium's sandbox.`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "-h" || args[0] === "--help" || args[0] === "help") {
    console.log(usage);
    return;
  }
  const desktop = args.includes("--desktop");
  const launchArgs = args.filter((arg) => arg !== "--desktop");
  // `orchestra --desktop` alone lets the desktop app reuse its last workspace or ask for one, as when opened from the OS menu.
  const reopen = desktop && !launchArgs.length;
  const mode = isMode(launchArgs[0]) ? launchArgs.shift() : "codex";
  const { engine, provider, serverArgs } = serverArguments(mode, launchArgs);
  if (engine !== "demo" && !reopen) await ensureSignedIn(engine, provider);
  const electron = desktop ? electronBinary() : undefined;
  const switches = desktop ? chromiumSwitches(electron) : [];
  const build = spawnSync(process.execPath, [join(root, "src/build-workspace.mjs")], { cwd: root, stdio: "inherit" });
  if (build.status !== 0) throw new Error("The workspace UI failed to build.");
  // The desktop shell starts the same server and reuses this launch's sign-in check.
  const child = desktop
    ? spawn(electron, [...switches, root, ...(reopen ? [] : [mode, ...launchArgs])], {
      stdio: "inherit", env: { ...process.env, ...(reopen ? {} : { ORCHESTRA_SIGNIN_CHECKED: "1" }) } })
    : spawn(process.execPath, [join(root, "src/workspace-server.ts"), ...serverArgs], { stdio: "inherit" });
  // Ctrl+C already reaches the server through the terminal's process group; forwarding it would cut shutdown short.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  child.on("exit", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
