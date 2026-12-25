import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LAMPAS_JAVA_VERSION } from "../mod-metadata";
import { DEPLOY_TOKEN_ENV } from "../release-resolver";

/** Minimum Java major version required to run Lampas servers (Minecraft 26.2 + JDK 25 flags). */
export const MIN_JAVA_MAJOR = Number(LAMPAS_JAVA_VERSION);

const PROBE_STRIPPED_ENV_KEYS = new Set([DEPLOY_TOKEN_ENV, "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS"]);

export interface JavaVersionInfo {
  major: number;
  raw: string;
}

export interface JavaCandidate {
  path: string;
  source: string;
  version: JavaVersionInfo | null;
}

export interface SkippedJavaCandidate {
  path: string;
  source: string;
  version: JavaVersionInfo;
}

export interface ResolveJavaOptions {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  home?: string;
  /** Minimum required Java major version (default: MIN_JAVA_MAJOR). Pass 0 to disable version checking. */
  minMajor?: number;
  /** Override standard OS JVM parent directories (pass [] to disable fallback directory scan). */
  systemSearchDirs?: string[];
  /** Custom version detector (defaults to detectJavaVersion). */
  detectVersion?: (javaBin: string) => JavaVersionInfo | null;
}

export interface ResolveJavaResult {
  javaBin: string | null;
  source: string | null;
  version: JavaVersionInfo | null;
  skipped: SkippedJavaCandidate[];
  error?: string;
}

function getEnvVar(
  env: Record<string, string | undefined>,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (env[name] !== undefined) {
    return env[name];
  }
  if (platform === "win32") {
    const target = name.toLowerCase();
    for (const [key, value] of Object.entries(env)) {
      if (key.toLowerCase() === target && value !== undefined) {
        return value;
      }
    }
  }
  return undefined;
}

function isRunnableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) {
      return false;
    }
    if (platform !== "win32") {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function canonicalKey(filePath: string, platform: NodeJS.Platform): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync(filePath);
  } catch {
    resolved = path.resolve(filePath);
  }
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function hasWindowsPeHeader(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const header = Buffer.alloc(2);
    const bytesRead = fs.readSync(fd, header, 0, 2, 0);
    return bytesRead === 2 && header[0] === 0x4d && header[1] === 0x5a;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Parses a Java version string (e.g. "25.0.5.1", "17.0.21", "25-ea", "1.8.0_402") into major + raw.
 */
export function parseJavaVersionString(raw: string): JavaVersionInfo | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const legacy = trimmed.match(/^1\.(\d+)(?:[._+-]|$)/);
  if (legacy) {
    const major = Number(legacy[1]);
    return Number.isSafeInteger(major) && major > 0 ? { major, raw: trimmed } : null;
  }
  const modern = trimmed.match(/^(\d+)(?:[._+-]|$)/);
  if (modern) {
    const major = Number(modern[1]);
    return Number.isSafeInteger(major) && major > 0 ? { major, raw: trimmed } : null;
  }
  return null;
}

/**
 * Extracts JAVA_VERSION from a JDK `release` file's contents.
 */
export function parseJavaVersionFromRelease(content: string): JavaVersionInfo | null {
  const quoted = content.match(/^JAVA_VERSION="([^"\r\n]+)"/m);
  if (quoted) {
    return parseJavaVersionString(quoted[1]);
  }
  const bare = content.match(/^JAVA_VERSION=([^\s#\r\n]+)/m);
  if (bare) {
    return parseJavaVersionString(bare[1]);
  }
  return null;
}

/**
 * Extracts the Java version from `java -version` output (stderr/stdout).
 */
export function parseJavaVersionFromOutput(output: string): JavaVersionInfo | null {
  const match = output.match(/version\s+"([^"\r\n]+)"/i);
  return match ? parseJavaVersionString(match[1]) : null;
}

function probeProcessEnv(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const normalized = platform === "win32" ? key.toUpperCase() : key;
    if (!PROBE_STRIPPED_ENV_KEYS.has(normalized)) {
      clean[key] = value;
    }
  }
  return clean;
}

function readReleaseFileForJava(javaBin: string): string | null {
  const isBare = !javaBin.includes("/") && !javaBin.includes("\\");
  const resolved = isBare ? (Bun.which(javaBin) ?? javaBin) : javaBin;
  let real: string;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    real = resolved;
  }

  const binDir = path.dirname(real);
  if (path.basename(binDir).toLowerCase() !== "bin") {
    return null;
  }
  const homeDir = path.dirname(binDir);
  const candidates = [path.join(homeDir, "release")];
  if (path.basename(homeDir).toLowerCase() === "jre") {
    candidates.push(path.join(path.dirname(homeDir), "release"));
  }
  for (const releasePath of candidates) {
    try {
      return fs.readFileSync(releasePath, "utf-8");
    } catch {
      // try next
    }
  }
  return null;
}

/**
 * Detects a Java binary's version, reading the JDK `release` file first and falling back
 * to spawning `<javaBin> -version` when no `release` file is present (e.g. shims/wrappers).
 */
export function detectJavaVersion(
  javaBin: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): JavaVersionInfo | null {
  const release = readReleaseFileForJava(javaBin);
  if (release !== null) {
    const parsed = parseJavaVersionFromRelease(release);
    if (parsed) {
      return parsed;
    }
  }

  // Only spawn a subprocess when probing binaries for the current host OS.
  if (platform !== process.platform) {
    return null;
  }

  const isWin = platform === "win32";
  const lower = javaBin.toLowerCase();
  const isBatch = isWin && (lower.endsWith(".bat") || lower.endsWith(".cmd"));

  // Guard against spawning non-PE placeholder files named `.exe` on Windows.
  if (isWin && lower.endsWith(".exe") && fs.existsSync(javaBin) && !hasWindowsPeHeader(javaBin)) {
    return null;
  }

  if (isBatch && /["\r\n%]/.test(javaBin)) {
    return null;
  }

  const command = isBatch ? "cmd.exe" : javaBin;
  const args = isBatch ? ["/d", "/s", "/c", `""${javaBin}" -version"`] : ["-version"];

  try {
    const res = spawnSync(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf-8",
      timeout: 5_000,
      windowsHide: true,
      windowsVerbatimArguments: isBatch,
      env: probeProcessEnv(env, platform),
    });
    if (res.error || res.status !== 0 || res.signal !== null) {
      return null;
    }
    const combined = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
    return parseJavaVersionFromOutput(combined);
  } catch {
    return null;
  }
}

function parseNumericTuple(raw: string): number[] {
  const core = raw.split(/[+-]/, 1)[0] ?? raw;
  return core
    .split(/[._]/)
    .map((part) => Number(part))
    .filter((n) => Number.isFinite(n));
}

function compareRankedCandidates(
  a: { path: string; version: JavaVersionInfo | null },
  b: { path: string; version: JavaVersionInfo | null },
  minMajor: number,
): number {
  const av = a.version;
  const bv = b.version;
  if (av && bv) {
    // Prefer exact minMajor (e.g. Java 25 LTS) over newer untested majors (e.g. Java 26+).
    if (minMajor > 0) {
      const aExact = av.major === minMajor ? 0 : 1;
      const bExact = bv.major === minMajor ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      if (av.major !== bv.major) return av.major - bv.major;
    } else if (av.major !== bv.major) {
      return bv.major - av.major;
    }

    // Within the same major, prefer newer patch/update releases, then GA over pre-release (e.g. -ea).
    const aParts = parseNumericTuple(av.raw);
    const bParts = parseNumericTuple(bv.raw);
    const len = Math.max(aParts.length, bParts.length);
    for (let i = 0; i < len; i++) {
      const diff = (bParts[i] ?? 0) - (aParts[i] ?? 0);
      if (diff !== 0) return diff;
    }
    const aPrerelease = av.raw.includes("-") ? 1 : 0;
    const bPrerelease = bv.raw.includes("-") ? 1 : 0;
    if (aPrerelease !== bPrerelease) return aPrerelease - bPrerelease;
  } else if (av || bv) {
    return av ? -1 : 1;
  }

  // Prefer Oracle GraalVM within equivalent versions.
  const aGraal = isOracleGraalvm(a.path) ? 0 : 1;
  const bGraal = isOracleGraalvm(b.path) ? 0 : 1;
  if (aGraal !== bGraal) return aGraal - bGraal;

  return a.path.localeCompare(b.path);
}

function collectPathJavaCandidates(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): string[] {
  const pathEnv = getEnvVar(env, "PATH", platform);
  if (!pathEnv) {
    return [];
  }
  const delim = platform === "win32" ? ";" : ":";
  const exeNames = platform === "win32" ? ["java.exe", "java.cmd", "java.bat"] : ["java"];
  const results: string[] = [];

  for (const rawEntry of pathEnv.split(delim)) {
    let dir = rawEntry.trim();
    if (platform === "win32" && dir.startsWith('"') && dir.endsWith('"')) {
      dir = dir.slice(1, -1).trim();
    }
    if (!dir) {
      continue;
    }
    for (const exe of exeNames) {
      const candidate = path.join(dir, exe);
      if (isRunnableFile(candidate, platform)) {
        results.push(candidate);
        break;
      }
    }
  }
  return results;
}

function defaultSystemJavaDirs(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  home: string,
): string[] {
  if (platform === "win32") {
    const programFiles = getEnvVar(env, "ProgramFiles", platform) || "C:\\Program Files";
    const vendors = [
      "Java",
      "Eclipse Adoptium",
      "Microsoft",
      "Zulu",
      "GraalVM",
      "Oracle",
      "BellSoft",
      "Amazon Corretto",
      "SapMachine",
      "Semeru",
    ];
    return [
      ...vendors.map((v) => path.join(programFiles, v)),
      path.join(home, "Java"),
      path.join(home, ".jdks"),
    ];
  }
  if (platform === "darwin") {
    return [
      "/Library/Java/JavaVirtualMachines",
      path.join(home, "Library", "Java", "JavaVirtualMachines"),
      path.join(home, ".jdks"),
    ];
  }
  return ["/usr/lib/jvm", "/usr/java", path.join(home, ".jdks")];
}

function scanJvmParentDirs(dirs: string[], platform: NodeJS.Platform): string[] {
  const exeName = platform === "win32" ? "java.exe" : "java";
  const results: string[] = [];

  for (const parentDir of dirs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(parentDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }
      const jdkDir = path.join(parentDir, entry.name);
      const candidates =
        platform === "darwin"
          ? [
              path.join(jdkDir, "Contents", "Home", "bin", exeName),
              path.join(jdkDir, "bin", exeName),
            ]
          : [path.join(jdkDir, "bin", exeName)];
      for (const candidate of candidates) {
        if (isRunnableFile(candidate, platform)) {
          results.push(candidate);
          break;
        }
      }
    }
  }
  return results;
}

function scanSdkmanOtherCandidates(home: string, platform: NodeJS.Platform): string[] {
  if (platform === "win32") {
    return [];
  }
  const sdkmanDir = path.join(home, ".sdkman", "candidates", "java");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sdkmanDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: string[] = [];
  for (const entry of entries) {
    if (entry.name === "current") {
      continue;
    }
    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      continue;
    }
    const candidate = path.join(sdkmanDir, entry.name, "bin", "java");
    if (isRunnableFile(candidate, platform)) {
      results.push(candidate);
    }
  }
  return results;
}

/**
 * Resolves a Java binary meeting `minMajor` (default: 25) across JAVA_BIN, JAVA_HOME,
 * SDKMAN, all PATH entries, and standard OS JVM directories.
 *
 * - An explicit JAVA_BIN pointing to an older Java fails closed instead of silently switching binaries.
 * - JAVA_HOME, SDKMAN, and PATH candidates older than `minMajor` are skipped and recorded in `skipped`.
 */
export function resolveJavaBinary(options: ResolveJavaOptions = {}): ResolveJavaResult {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? os.homedir();
  const minMajor = options.minMajor ?? MIN_JAVA_MAJOR;
  const detect = options.detectVersion ?? ((bin: string) => detectJavaVersion(bin, platform, env));
  const exeName = platform === "win32" ? "java.exe" : "java";

  const skipped: SkippedJavaCandidate[] = [];
  const unverified: JavaCandidate[] = [];
  const seen = new Set<string>();

  // 1. Explicit JAVA_BIN override: fail closed if its detected version is too old.
  const envBin = getEnvVar(env, "JAVA_BIN", platform)?.trim();
  if (envBin && isRunnableFile(envBin, platform)) {
    const version = minMajor === 0 ? null : detect(envBin);
    if (minMajor > 0 && version !== null && version.major < minMajor) {
      const candidate: SkippedJavaCandidate = { path: envBin, source: "JAVA_BIN", version };
      return {
        javaBin: null,
        source: null,
        version: null,
        skipped: [candidate],
        error: `JAVA_BIN (${envBin}) is Java ${version.raw}, but Java ${minMajor} or newer is required.`,
      };
    }
    return { javaBin: envBin, source: "JAVA_BIN", version, skipped };
  }

  const checkOrderedCandidate = (
    candidatePath: string,
    source: string,
  ): ResolveJavaResult | null => {
    const key = canonicalKey(candidatePath, platform);
    if (seen.has(key)) {
      return null;
    }
    seen.add(key);

    if (minMajor === 0) {
      return { javaBin: candidatePath, source, version: null, skipped };
    }
    const version = detect(candidatePath);
    if (version !== null && version.major >= minMajor) {
      return { javaBin: candidatePath, source, version, skipped };
    }
    if (version !== null && version.major < minMajor) {
      skipped.push({ path: candidatePath, source, version });
      return null;
    }
    unverified.push({ path: candidatePath, source, version: null });
    return null;
  };

  // 2. JAVA_HOME
  const javaHome = getEnvVar(env, "JAVA_HOME", platform)?.trim();
  if (javaHome) {
    const homeCandidate = path.join(javaHome, "bin", exeName);
    if (isRunnableFile(homeCandidate, platform)) {
      const match = checkOrderedCandidate(homeCandidate, "JAVA_HOME");
      if (match) return match;
    }
  }

  // 3. SDKMAN current (non-Windows)
  if (platform !== "win32") {
    const sdkmanCurrent = path.join(
      home,
      ".sdkman",
      "candidates",
      "java",
      "current",
      "bin",
      "java",
    );
    if (isRunnableFile(sdkmanCurrent, platform)) {
      const match = checkOrderedCandidate(sdkmanCurrent, "SDKMAN");
      if (match) return match;
    }
  }

  // 4. All java binaries on PATH (in PATH order)
  for (const pathCandidate of collectPathJavaCandidates(env, platform)) {
    const match = checkOrderedCandidate(pathCandidate, "PATH");
    if (match) return match;
  }

  // 5. Unordered fallback tiers: other SDKMAN candidates, then standard OS JVM install dirs.
  const checkUnorderedTier = (paths: string[], source: string): ResolveJavaResult | null => {
    const compatible: JavaCandidate[] = [];
    for (const candidatePath of paths) {
      const key = canonicalKey(candidatePath, platform);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);

      if (minMajor === 0) {
        compatible.push({ path: candidatePath, source, version: null });
        continue;
      }
      const version = detect(candidatePath);
      if (version !== null && version.major >= minMajor) {
        compatible.push({ path: candidatePath, source, version });
      } else if (version !== null && version.major < minMajor) {
        skipped.push({ path: candidatePath, source, version });
      } else {
        unverified.push({ path: candidatePath, source, version: null });
      }
    }
    if (compatible.length === 0) {
      return null;
    }
    compatible.sort((a, b) => compareRankedCandidates(a, b, minMajor));
    const best = compatible[0];
    return { javaBin: best.path, source: best.source, version: best.version, skipped };
  };

  const sdkmanMatch = checkUnorderedTier(scanSdkmanOtherCandidates(home, platform), "SDKMAN");
  if (sdkmanMatch) return sdkmanMatch;

  const systemDirs = options.systemSearchDirs ?? defaultSystemJavaDirs(env, platform, home);
  if (systemDirs.length > 0) {
    const systemMatch = checkUnorderedTier(scanJvmParentDirs(systemDirs, platform), "system");
    if (systemMatch) return systemMatch;
  }

  // No compatible Java found.
  if (skipped.length > 0) {
    const lines = [
      `Java ${minMajor} or newer is required, but no compatible Java installation was found.`,
      "  Skipped incompatible Java installations:",
      ...skipped.map((c) => `  - ${c.source}: ${c.path} (Java ${c.version.raw})`),
      `Install Java ${minMajor}+ and set JAVA_BIN, JAVA_HOME, or add it to PATH.`,
    ];
    return { javaBin: null, source: null, version: null, skipped, error: lines.join("\n") };
  }

  const firstUnverified = unverified[0];
  if (firstUnverified) {
    return {
      javaBin: null,
      source: null,
      version: null,
      skipped,
      error: `Java ${minMajor} or newer is required, but the Java version could not be determined for ${firstUnverified.source} (${firstUnverified.path}) and no verified Java ${minMajor}+ installation was found. Install Java ${minMajor}+ and set JAVA_BIN, JAVA_HOME, or add it to PATH.`,
    };
  }

  return {
    javaBin: null,
    source: null,
    version: null,
    skipped,
    error: `Java ${minMajor} or newer is required, but no Java installation was found. Install Java ${minMajor}+ and set JAVA_BIN, JAVA_HOME, or add it to PATH.`,
  };
}

/**
 * Locates the preferred Java binary (JAVA_BIN, JAVA_HOME, SDKMAN, PATH).
 * Skips candidates whose detected version is below `minMajor` (default: 25).
 */
export function findJavaBinary(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
  minMajor: number = MIN_JAVA_MAJOR,
): string {
  const resolved = resolveJavaBinary({
    env,
    platform,
    home,
    minMajor,
    systemSearchDirs: [],
  });
  if (resolved.javaBin) {
    return resolved.javaBin;
  }
  if (resolved.skipped.length === 0 && minMajor > 0) {
    const unchecked = resolveJavaBinary({
      env,
      platform,
      home,
      minMajor: 0,
      systemSearchDirs: [],
    });
    if (unchecked.javaBin) {
      return unchecked.javaBin;
    }
  }
  return "java";
}

/**
 * Detects Oracle GraalVM from the runtime's release file (GraalVM CE reports a different IMPLEMENTOR).
 * Mirror of tools/scripts/start.py is_oracle_graalvm.
 */
export function isOracleGraalvm(javaBin: string): boolean {
  const release = readReleaseFileForJava(javaBin);
  if (release === null) {
    return false;
  }
  return (
    release.includes("GRAALVM_VERSION=") && release.includes('IMPLEMENTOR="Oracle Corporation"')
  );
}
