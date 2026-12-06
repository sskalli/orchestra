// Launch logic shared by the terminal launcher and the desktop shell.
import { accessSync, constants } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, delimiter, join, resolve } from "node:path";

const modes = /^(codex(:.+)?|claude|demo)$/;

export function isMode(arg) {
  return typeof arg === "string" && modes.test(arg);
}

/** A project ID from a folder name: letters, digits, "-" and "_", unique among those already taken. */
export function folderId(path, taken = []) {
  const base = basename(resolve(path)).replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^[^a-zA-Z0-9]+/, "") || "folder";
  let id = base;
  for (let suffix = 2; taken.includes(id); suffix++) id = `${base}-${suffix}`;
  return id;
}

/**
 * Turns `orchestra <mode> [path ... | --project ID=path ...]` into the workspace server's arguments. One path keeps
 * the single-folder form; several paths become projects named after their folders.
 */
export function serverArguments(mode, args) {
  const [engine, provider = "openai"] = mode.split(":");
  if (engine === "demo") {
    if (args.length) throw new Error("The demo takes no repositories.");
    return { engine, provider, serverArgs: [] };
  }
  const rest = [...args];
  const serverArgs = ["--engine", engine];
  if (provider !== "openai") serverArgs.push("--provider", provider);
  const paths = [];
  while (rest.length && !rest[0].startsWith("-")) paths.push(rest.shift());
  if (paths.length === 1) serverArgs.push("--live", paths[0]);
  else {
    const ids = [];
    for (const path of paths) {
      ids.push(folderId(path, ids));
      serverArgs.push("--project", `${ids.at(-1)}=${resolve(path)}`);
    }
  }
  serverArgs.push(...rest);
  return { engine, provider, serverArgs };
}

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function onPath(name) {
  return (process.env.PATH ?? "").split(delimiter).some((directory) => directory && executable(join(directory, name)));
}

export function codexBinary() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  if (onPath("codex")) return "codex";
  return ["/usr/lib/chatgpt/resources/codex", "/Applications/ChatGPT.app/Contents/Resources/codex"].find(executable);
}

export function claudeBinary() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  return onPath("claude") ? "claude" : undefined;
}

/**
 * Checks the engine's sign-in without prompting. `signedIn` is true when no check applies.
 * `binary` and `login` name the command that signs in; `skipped` explains a check that could not run.
 */
export function signInStatus(engine, provider) {
  if (engine === "claude") {
    const binary = claudeBinary();
    if (!binary) return { signedIn: true, skipped: "Claude Code CLI not found on PATH; skipping the sign-in check. Set CLAUDE_BIN to check it." };
    const status = spawnSync(binary, ["auth", "status"], { encoding: "utf8" });
    let signedIn = false;
    try { signedIn = JSON.parse(status.stdout).loggedIn === true; } catch { signedIn = status.status === 0; }
    return { signedIn, binary, login: ["auth", "login"], message: "Claude Code is not signed in." };
  }
  const binary = codexBinary();
  if (!binary) throw new Error("Codex was not found. Install it or set CODEX_BIN to its path.");
  process.env.CODEX_BIN = binary;
  // A custom provider authenticates with its own environment variable, not the ChatGPT sign-in.
  if (provider !== "openai") return { signedIn: true, binary };
  const signedIn = spawnSync(binary, ["login", "status"], { stdio: "ignore" }).status === 0;
  return { signedIn, binary, login: ["login"], message: "Codex is not signed in with ChatGPT." };
}
