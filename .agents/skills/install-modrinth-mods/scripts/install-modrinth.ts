import * as path from "node:path";

function printUsage() {
  console.log(`
Install Upstream Mod Tool (wraps lampasctl)

Usage:
  bun run .agents/skills/install-modrinth-mods/scripts/install-modrinth.ts <query> [options]

Arguments:
  <query>                           Modrinth/CurseForge slug, ID, URL, or direct .jar URL

Options:
  -s, --side <client|server|both>   Target distribution side
  -v, --version <version>           Specific version number, Modrinth version ID, or CurseForge file ID
  --provider <modrinth|curseforge|direct>
  --id <id>                         Descriptor ID for a direct URL
  --sha256 <hex>                    Expected SHA-256 for a direct URL
  -p, --pack <path>                 Pack directory path (default: ./pack)
  --skip-validate                   Skip lampasctl validate
  --skip-meta-check                 Pass --skip-meta-check to lampasctl validate
`);
}

function runCommand(cmd: string[], cwd: string): void {
  const result = Bun.spawnSync({
    cmd,
    cwd,
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  });
  if (result.exitCode !== 0) {
    throw new Error(`Command failed with exit code ${result.exitCode}: ${cmd.join(" ")}`);
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    printUsage();
    process.exit(args.length === 0 ? 1 : 0);
  }

  let query = "";
  let side: "client" | "server" | "both" | undefined;
  let versionId: string | undefined;
  let provider: "modrinth" | "curseforge" | "direct" | undefined;
  let id: string | undefined;
  let sha256: string | undefined;
  let packDir = path.resolve(process.cwd(), "pack");
  let skipValidate = false;
  let skipMetaCheck = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === "-s" || arg === "--side") && args[i + 1]) {
      side = args[++i] as "client" | "server" | "both";
    } else if ((arg === "-v" || arg === "--version") && args[i + 1]) {
      versionId = args[++i];
    } else if (arg === "--provider" && args[i + 1]) {
      provider = args[++i] as "modrinth" | "curseforge" | "direct";
    } else if (arg === "--id" && args[i + 1]) {
      id = args[++i];
    } else if (arg === "--sha256" && args[i + 1]) {
      sha256 = args[++i];
    } else if ((arg === "-p" || arg === "--pack") && args[i + 1]) {
      packDir = path.resolve(args[++i]);
    } else if (arg === "--skip-validate") {
      skipValidate = true;
    } else if (arg === "--skip-meta-check") {
      skipMetaCheck = true;
    } else if (!arg.startsWith("-")) {
      query = arg;
    }
  }

  if (!query) {
    console.error("Error: Please specify a mod slug, project ID, or URL.");
    process.exit(1);
  }

  if (side && !["client", "server", "both"].includes(side)) {
    console.error(`Error: Invalid side '${side}'. Must be 'client', 'server', or 'both'.`);
    process.exit(1);
  }

  if (provider && !["modrinth", "curseforge", "direct"].includes(provider)) {
    console.error(
      `Error: Invalid provider '${provider}'. Must be 'modrinth', 'curseforge', or 'direct'.`,
    );
    process.exit(1);
  }

  const rootDir = path.dirname(packDir);

  console.log("=================================================");
  console.log("Installing Mod via lampasctl");
  console.log("=================================================");
  console.log(`Query:       ${query}`);
  console.log(`Provider:    ${provider || "auto"}`);
  console.log(`Side:        ${side || "auto-detect"}`);
  console.log(`Version:     ${versionId || "latest-compatible"}`);
  console.log(`Pack Dir:    ${packDir}\n`);

  const addCmd = ["bun", "run", "lampasctl", "add", query, "--pack", packDir];
  if (side) addCmd.push("--side", side);
  if (provider) addCmd.push("--provider", provider);
  if (versionId) addCmd.push("--version", versionId);
  if (id) addCmd.push("--id", id);
  if (sha256) addCmd.push("--sha256", sha256);

  runCommand(addCmd, rootDir);

  if (!skipValidate) {
    console.log("\nRunning lampasctl validate...");
    const validateCmd = [
      "bun",
      "run",
      "lampasctl",
      "validate",
      "--pack",
      packDir,
      ...(skipMetaCheck ? ["--skip-meta-check"] : []),
    ];
    runCommand(validateCmd, rootDir);
  }

  console.log("\nMod installation and validation completed successfully.");
}

try {
  main();
} catch (err) {
  console.error("\n[Install Mod Error]:", err instanceof Error ? err.message : String(err));
  process.exit(1);
}
