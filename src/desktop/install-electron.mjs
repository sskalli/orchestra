// Makes sure Electron's program is in node_modules before the desktop app starts.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

const executables = { darwin: "Electron.app/Contents/MacOS/Electron", win32: "electron.exe" };

/**
 * npm no longer runs Electron's download at install time; Electron fetches its program the first time it is used.
 * Its unpacker is a native module built for recent CPUs, and crashes with "Illegal instruction" on processors
 * without AVX. When that happens, the same checked download is unpacked with the system's unzip instead.
 */
export async function ensureElectron() {
  let folder;
  try {
    folder = dirname(require.resolve("electron/package.json"));
  } catch {
    throw new Error("The desktop app needs Electron. Run `npm ci` in the Orchestra repository.");
  }
  const { version } = require(join(folder, "package.json"));
  const executable = executables[process.platform] ?? "electron";
  const dist = join(folder, "dist");
  const installed = () => {
    try {
      return readFileSync(join(folder, "path.txt"), "utf8") === executable &&
        readFileSync(join(dist, "version"), "utf8").replace(/^v/, "").trim() === version && existsSync(join(dist, executable));
    } catch {
      return false;
    }
  };
  if (installed()) return;
  console.log(`Installing Electron ${version} for the desktop app…`);
  const attempt = spawnSync(process.execPath, [join(folder, "install.js")], { stdio: "inherit" });
  if (attempt.status === 0 && installed()) return;
  console.log(`Electron's unpacker failed (${attempt.signal ?? `exit ${attempt.status}`}); unpacking with the system unzip instead.`);
  const { downloadArtifact } = createRequire(join(folder, "package.json"))("@electron/get");
  const zip = await downloadArtifact({ version, artifactName: "electron", platform: process.platform, arch: process.arch,
    checksums: require(join(folder, "checksums.json")) });
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });
  try {
    execFileSync("unzip", ["-q", "-o", zip, "-d", dist], { stdio: "inherit" });
  } catch {
    throw new Error(`Could not unpack Electron. Install unzip, or unpack ${zip} into ${dist} yourself.`);
  }
  if (existsSync(join(dist, "electron.d.ts"))) renameSync(join(dist, "electron.d.ts"), join(folder, "electron.d.ts"));
  writeFileSync(join(folder, "path.txt"), executable);
  if (!installed()) throw new Error("Electron did not install correctly. Delete node_modules/electron and run `npm ci` again.");
}
