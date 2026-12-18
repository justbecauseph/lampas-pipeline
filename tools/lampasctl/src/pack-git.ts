import { spawnSync } from "node:child_process";

export interface PackGitState {
  isGitRepo: boolean;
  commit?: string;
  isDirty: boolean;
  dirtyEntries: string[];
  error?: string;
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * Inspects git status and HEAD commit for a pack directory (typically `pack/`, a submodule
 * of `lampas2-pack`). Never throws; returns structured diagnostics for `manifest` and `publish`.
 */
export function inspectPackGitState(packDir: string): PackGitState {
  const workTree = spawnSync("git", ["-C", packDir, "rev-parse", "--is-inside-work-tree"], {
    encoding: "utf-8",
  });

  if (workTree.error) {
    return {
      isGitRepo: false,
      isDirty: false,
      dirtyEntries: [],
      error: workTree.error.message,
    };
  }

  if (workTree.status !== 0 || workTree.stdout.trim() !== "true") {
    return {
      isGitRepo: false,
      isDirty: false,
      dirtyEntries: [],
    };
  }

  const headRes = spawnSync("git", ["-C", packDir, "rev-parse", "HEAD"], {
    encoding: "utf-8",
  });
  const commit = headRes.status === 0 ? headRes.stdout.trim() : "";
  if (!FULL_SHA_RE.test(commit)) {
    return {
      isGitRepo: true,
      isDirty: true,
      dirtyEntries: [],
      error: "pack repository has no commits (HEAD is unborn)",
    };
  }

  const statusRes = spawnSync(
    "git",
    ["-C", packDir, "status", "--porcelain=v1", "--untracked-files=all", "--", "."],
    { encoding: "utf-8" },
  );
  if (statusRes.status !== 0) {
    return {
      isGitRepo: true,
      commit,
      isDirty: true,
      dirtyEntries: [],
      error: statusRes.stderr.trim() || `git status exited with ${statusRes.status}`,
    };
  }

  const dirtyEntries = statusRes.stdout
    .split(/\r?\n/)
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.length > 0);

  return {
    isGitRepo: true,
    commit,
    isDirty: dirtyEntries.length > 0,
    dirtyEntries,
  };
}
