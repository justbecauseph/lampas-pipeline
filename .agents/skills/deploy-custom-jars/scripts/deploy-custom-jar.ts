import * as path from "node:path";
import * as fs from "node:fs";

function printUsage() {
  console.log(`
Deploy Custom JAR Tool

Usage:
  bun run .agents/skills/deploy-custom-jars/scripts/deploy-custom-jar.ts <path-to-jar> [options]

Options:
  --side <client|server|both>   Distribution target (default: both)
  --pack <path>                 Pack directory (default: ./pack)
  --portal <url>                Override Portal base URL for manifest generation
  --dual                        Also generate manifest/localhost and manifest/dev via manifest:dual
  --skip-meta-check             Pass --skip-meta-check to lampasctl validate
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

  let jarPath = "";
  let side: "client" | "server" | "both" = "both";
  let packDir = path.resolve(process.cwd(), "pack");
  let portalUrl: string | undefined;
  let dual = false;
  let skipMetaCheck = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--side" && args[i + 1]) {
      side = args[++i] as "client" | "server" | "both";
    } else if (arg === "--pack" && args[i + 1]) {
      packDir = path.resolve(args[++i]);
    } else if (arg === "--portal" && args[i + 1]) {
      portalUrl = args[++i];
    } else if (arg === "--dual") {
      dual = true;
    } else if (arg === "--skip-meta-check") {
      skipMetaCheck = true;
    } else if (!arg.startsWith("-")) {
      jarPath = path.resolve(arg);
    }
  }

  if (!jarPath || !fs.existsSync(jarPath)) {
    console.error(`Error: JAR file not found at: ${jarPath}`);
    process.exit(1);
  }

  if (!["client", "server", "both"].includes(side)) {
    console.error(`Error: Invalid side '${side}'. Must be 'client', 'server', or 'both'.`);
    process.exit(1);
  }

  const rootDir = path.dirname(packDir);

  console.log("=================================================");
  console.log("Deploying Custom JAR via lampasctl");
  console.log("=================================================");
  console.log(`Source JAR: ${jarPath}`);
  console.log(`Target Side: ${side}`);
  console.log(`Pack Dir:   ${packDir}\n`);

  console.log("[1/3] Running lampasctl add...");
  runCommand(
    ["bun", "run", "lampasctl", "add", jarPath, "--side", side, "--pack", packDir],
    rootDir,
  );

  console.log("\n[2/3] Running lampasctl validate...");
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

  if (dual) {
    console.log(
      "\n[3/3] Generating dual manifests (localhost:3000 and https://dev.lampas.town)...",
    );
    runCommand(["bun", "run", "manifest:dual"], rootDir);
  } else if (portalUrl) {
    console.log(`\n[3/3] Regenerating manifests for ${portalUrl}...`);
    runCommand(
      [
        "bun",
        "run",
        "lampasctl",
        "manifest",
        "--pack",
        packDir,
        "--portal",
        portalUrl,
        ...(skipMetaCheck ? ["--skip-meta-check"] : []),
      ],
      rootDir,
    );
  } else {
    console.log("\n[3/3] Manifests updated by lampasctl add.");
  }

  console.log("\nCustom JAR staged and validated successfully.");
}

try {
  main();
} catch (err) {
  console.error("\n[Deploy Custom JAR Error]:", err instanceof Error ? err.message : String(err));
  process.exit(1);
}
