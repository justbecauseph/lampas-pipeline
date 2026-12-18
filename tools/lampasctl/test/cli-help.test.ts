import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "../src/cli";

const cliPath = path.resolve(__dirname, "../src/cli.ts");

function runCli(args: string[], cwd: string) {
  return spawnSync("bun", ["run", cliPath, ...args], {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, LAMPASCTL_VERSION: "1.10.0-test" },
  });
}

describe("lampasctl subcommand --help handling (#248)", () => {
  test("parseArgs treats --help and -h as boolean flags without swallowing positionals", () => {
    const parsed = parseArgs(["start", "--help", "/srv/lampas"]);
    expect(parsed.command).toBe("start");
    expect(parsed.flags.help).toBe("true");
    expect(parsed.positional).toEqual(["/srv/lampas"]);

    const shortParsed = parseArgs(["manifest", "-h", "--no-portal-diff"]);
    expect(shortParsed.command).toBe("manifest");
    expect(shortParsed.flags.help).toBe("true");
    expect(shortParsed.flags["no-portal-diff"]).toBe("true");

    const helpSub = parseArgs(["help", "publish"]);
    expect(helpSub.command).toBe("help");
    expect(helpSub.positional).toEqual(["publish"]);

    const addOptional = parseArgs(["add", "--optional", "appleskin", "--side", "client"]);
    expect(addOptional.command).toBe("add");
    expect(addOptional.flags.optional).toBe("true");
    expect(addOptional.flags.side).toBe("client");
    expect(addOptional.positional).toEqual(["appleskin"]);
  });

  test("subcommands with --help and -h print usage and exit 0 without executing side effects", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lampas-cli-help-test-"));
    try {
      const subcommands = [
        "start",
        "manifest",
        "publish",
        "validate",
        "deploy",
        "restart",
        "resolve",
        "monitor",
        "install",
        "add",
        "remove",
        "rm",
        "check-updates",
        "diff",
        "import",
        "enrich",
        "recover",
        "self-update",
      ];

      for (const cmd of subcommands) {
        for (const flag of ["--help", "-h"]) {
          const res = runCli([cmd, flag], tmpDir);
          expect(res.status).toBe(0);
          expect(res.stdout).toContain("Usage:");
          expect(res.stdout).toContain(cmd === "rm" ? "remove" : cmd);
          expect(res.stderr).toBe("");
        }
      }

      // Neither manifest/ nor .lampas/ should have been created in tmpDir.
      expect(fs.readdirSync(tmpDir)).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("help <command> prints focused usage for that command", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lampas-cli-help-cmd-"));
    try {
      const res = runCli(["help", "publish"], tmpDir);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("publish");
      expect(res.stdout).toContain("--allow-dirty");
      expect(res.stdout).toContain("--skip-store-check");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
