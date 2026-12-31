import fs from "node:fs";
import path from "node:path";

// A summary identifies one installation, not the staging parent or an older sibling.
export function resolveInstalledRoot({ repoRoot, outputDirectory, summaryOutput }) {
  const valid = (root) => fs.existsSync(path.join(root, "Engine", "Build", "InstalledBuild.txt"));
  if (summaryOutput) {
    const root = path.isAbsolute(summaryOutput) ? summaryOutput : path.resolve(repoRoot, summaryOutput);
    if (valid(root)) return root;
    // Older summaries named the Engine subdirectory instead of the installation root.
    if (path.basename(root).toLowerCase() === "engine" && valid(path.dirname(root))) return path.dirname(root);
    return null; // Never fall back to a different build when a recorded output is missing.
  }
  const windows = path.join(outputDirectory, "Windows");
  if (fs.existsSync(windows)) return valid(windows) ? windows : null;
  return valid(outputDirectory) ? outputDirectory : null;
}
