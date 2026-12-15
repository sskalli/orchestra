import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFileTree, treeFiles } from "../../src/web/components/diff/diff-tree.ts";

test("changed files form a folder tree with compacted single-child folders and totals", () => {
  const file = (path: string, additions = 1, deletions = 0) => ({ path, additions, deletions });
  const files = [file("src/components/ui/Button.tsx", 3, 1), file("src/components/ui/Card.tsx", 2), file("README.md"),
    file("src/index.ts", 0, 4), file("docs/guide/setup/intro.md", 5)];
  const tree = buildFileTree(files, (entry) => entry.path, "repo");
  const shape = (nodes: typeof tree): unknown[] => nodes.map((node) =>
    node.kind === "dir" ? [node.name, node.additions, node.deletions, shape(node.children)] : node.name);
  assert.deepEqual(shape(tree), [
    ["docs/guide/setup", 5, 0, ["intro.md"]],
    ["src", 5, 5, [["components/ui", 5, 1, ["Button.tsx", "Card.tsx"]], "index.ts"]],
    "README.md",
  ]);
  assert.equal(tree[1].kind === "dir" && tree[1].children[0].key, "repo\0dir\0src/components/ui");
  assert.deepEqual(treeFiles(tree).map(({ path }) => path), ["docs/guide/setup/intro.md", "src/components/ui/Button.tsx",
    "src/components/ui/Card.tsx", "src/index.ts", "README.md"]);
});
