// Fails when browser or shared code imports something it cannot run with: Node built-ins, or server-only modules.
// Type-only imports count too, so the browser's types never depend on the server's internals.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const rules = [
  { folder: "src/shared", forbidden: ["src/server", "src/web", "src/cli", "src/desktop"] },
  { folder: "src/web", forbidden: ["src/server", "src/cli", "src/desktop"] },
];
const files = (folder) => readdirSync(folder, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
  .map((entry) => join(entry.parentPath, entry.name));
const specifiers = (text) => [...text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g)].map((match) => match[1]);

const problems = [];
for (const { folder, forbidden } of rules) {
  for (const file of files(folder)) {
    for (const specifier of specifiers(readFileSync(file, "utf8"))) {
      if (specifier.startsWith("node:")) problems.push(`${file}: imports ${specifier}`);
      if (!specifier.startsWith(".")) continue;
      const target = relative(".", resolve(dirname(file), specifier));
      const layer = forbidden.find((path) => target === path || target.startsWith(path + "/"));
      if (layer) problems.push(`${file}: imports ${target}, which belongs to ${layer}`);
    }
  }
}
if (problems.length) {
  console.error(`Import boundary violations:\n${problems.map((problem) => `  ${problem}`).join("\n")}`);
  process.exit(1);
}
