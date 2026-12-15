// Fails when browser or shared code imports something it cannot run with: Node built-ins, or server-only modules.
// Type-only imports count too, so the browser's types never depend on the server's internals.
import { readFileSync, readdirSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const rules = [
  { folder: "src/shared", forbidden: ["src/server", "src/web", "src/cli", "src/desktop"] },
  { folder: "src/web", forbidden: ["src/server", "src/cli", "src/desktop"] },
];
const builtins = new Set(builtinModules);
const repositoryPath = (path) => relative(root, path).split(sep).join("/");
const files = (folder) => readdirSync(join(root, folder), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
  .map((entry) => join(entry.parentPath, entry.name));
const specifiers = (text) => [...text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g)].map((match) => match[1]);

const problems = [];
for (const { folder, forbidden } of rules) {
  for (const file of files(folder)) {
    const name = repositoryPath(file);
    for (const specifier of specifiers(readFileSync(file, "utf8"))) {
      if (specifier.startsWith("node:") || builtins.has(specifier.split("/")[0])) {
        problems.push(`${name}: imports the Node built-in ${specifier}`);
        continue;
      }
      if (!specifier.startsWith(".")) continue;
      const target = repositoryPath(resolve(dirname(file), specifier));
      const layer = forbidden.find((path) => target === path || target.startsWith(path + "/"));
      if (layer) problems.push(`${name}: imports ${target}, which belongs to ${layer}`);
    }
  }
}
if (problems.length) {
  console.error(`Import boundary violations:\n${problems.map((problem) => `  ${problem}`).join("\n")}`);
  process.exit(1);
}
