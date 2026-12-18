import * as fs from "node:fs";
import * as path from "node:path";
import {
  computeFileHashesStreaming,
  isValidServerAddress,
  parseTomlFile,
  readJsonFile,
} from "./utils";
import type {
  BlacklistTarget,
  FilePolicy,
  PackConfig,
  PackLock,
  ProviderConfig,
  ResolvedArtifact,
} from "./types";
import {
  describeBlacklistRule,
  matchingBlacklistRules,
  parsePackBlacklistRules,
} from "./blacklist";
import { HOLD_DESCRIPTOR_DIRS, parsePackHoldRules, unmatchedHolds } from "./hold";
import {
  clientStaticFilePolicy,
  commonStaticFilePolicy,
  validateClientFilePaths,
  validateClientPreserveList,
  validateConfigPatches,
  validateProtectedClientFiles,
} from "./config-patches";
import { verifyFabricLoaderCompatibility } from "./fabric-meta-validator";
import { computeManifests } from "./manifest";
import { checkPackModMetadata } from "./mod-metadata";
import { readPackPortalBaseUrl } from "./portal";

function requireExactStringIdentity(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim() !== value ||
    /\s/.test(value)
  ) {
    throw new Error(`${label} must be a non-empty exact string without whitespace.`);
  }
  return value;
}

function requirePositiveIntegerIdentity(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer.`);
  }
  return value;
}

function blacklistTarget(
  modId: string,
  providerInput: unknown,
  sourceKind: "descriptor" | "lock",
): BlacklistTarget {
  const provider =
    providerInput && typeof providerInput === "object"
      ? (providerInput as Record<string, unknown>)
      : {};
  const type = typeof provider.type === "string" ? provider.type : "direct";
  const target: BlacklistTarget = {
    modId,
    provider: type as ProviderConfig["type"],
  };

  if (type === "modrinth") {
    const projectId = sourceKind === "descriptor" ? provider.project_id : provider.projectId;
    const versionId = sourceKind === "descriptor" ? provider.version_id : provider.versionId;
    target.projectId = requireExactStringIdentity(projectId, "Modrinth project_id");
    target.versionId = requireExactStringIdentity(versionId, "Modrinth version_id");
  } else if (type === "curseforge") {
    const projectId = sourceKind === "descriptor" ? provider.project_id : provider.projectId;
    const fileId = sourceKind === "descriptor" ? provider.file_id : provider.fileId;
    target.projectId = requirePositiveIntegerIdentity(projectId, "CurseForge project_id");
    target.versionId = requirePositiveIntegerIdentity(
      fileId,
      sourceKind === "descriptor" ? "CurseForge file_id" : "CurseForge fileId",
    );

    if (
      sourceKind === "lock" &&
      provider.versionId !== undefined &&
      provider.versionId !== provider.fileId
    ) {
      throw new Error(
        "CurseForge lock versionId must equal its authoritative fileId when both are present.",
      );
    }
  }
  return target;
}

function logBlacklistMatches(
  rules: ReturnType<typeof parsePackBlacklistRules>,
  target: BlacklistTarget,
  source: string,
): boolean {
  const matches = matchingBlacklistRules(rules, target);
  for (const rule of matches) {
    console.error(`  ✗ [Blacklisted Artifact] ${source} matches ${describeBlacklistRule(rule)}`);
  }
  return matches.length > 0;
}

export interface LoaderDefinition {
  type: "fabric";
  version: string;
}

export function validateLoaderDefinition(minecraft: unknown, loader: unknown): LoaderDefinition {
  if (typeof minecraft !== "string" || minecraft.trim().length === 0) {
    throw new Error("Invalid pack definition: 'pack.minecraft' must be a non-empty string.");
  }

  if (!loader || typeof loader !== "object") {
    throw new Error("Invalid pack definition: '[loader]' section is missing or not an object.");
  }

  const l = loader as Record<string, any>;
  if (!l.type) {
    throw new Error("Invalid pack definition: '[loader.type]' is required.");
  }
  if (l.type !== "fabric") {
    throw new Error(`Unsupported mod loader '${l.type}'. Lampas supports Fabric releases only.`);
  }

  if (typeof l.version !== "string" || l.version.trim().length === 0) {
    throw new Error("Invalid loader version: 'loader.version' must be a non-empty string.");
  }

  return {
    type: "fabric",
    version: l.version.trim(),
  };
}

export function validateDescriptorOptional(
  definition: Record<string, unknown>,
  defaultType: "mod" | "shader" | "resourcepack",
  source: string,
): void {
  const rawOptional = definition.optional;
  if (rawOptional === undefined) return;
  if (typeof rawOptional !== "boolean") {
    throw new Error(`${source}: 'optional' must be a boolean.`);
  }
  const effectiveType = typeof definition.type === "string" ? definition.type : defaultType;
  const isNonMod =
    effectiveType === "shader" ||
    effectiveType === "resourcepack" ||
    defaultType === "shader" ||
    defaultType === "resourcepack";
  if (isNonMod) {
    throw new Error(
      `${source}: 'optional' is only allowed on mod descriptors, not ${effectiveType}s.`,
    );
  }
  if (rawOptional === true && definition.side !== "client") {
    throw new Error(
      `${source}: 'optional = true' is only valid when side is 'client' (got side '${String(definition.side)}').`,
    );
  }
}

export interface ValidateOptions {
  packDir: string;
  lockFile: string;
  checkFabricMeta?: boolean;
  /** Read fabric.mod.json from every mod jar per side. Defaults to true; tests with placeholder artifacts turn it off. */
  checkModMetadata?: boolean;
  /** Verify every pack.lock.json artifact still has a matching descriptor TOML. Defaults to true. */
  checkOrphanLockEntries?: boolean;
  /** Verify local files referenced by `lampas` lock entries exist and match SHA-256 and size. Defaults to checkModMetadata !== false. */
  checkStagedFiles?: boolean;
}

const DESCRIPTOR_DIRS: ReadonlyArray<{
  directory: string;
  defaultType: "mod" | "shader" | "resourcepack";
}> = [
  { directory: "mods", defaultType: "mod" },
  { directory: "shaderpacks", defaultType: "shader" },
  { directory: "shaders", defaultType: "shader" },
  { directory: "resourcepacks", defaultType: "resourcepack" },
];

interface ParsedDescriptor {
  id: string;
  directory: string;
  file: string;
  source: string;
  defaultType: "mod" | "shader" | "resourcepack";
  definition: Record<string, unknown>;
}

function checkDescriptorLockPinDrift(
  entry: ParsedDescriptor,
  artifact: ResolvedArtifact,
): string[] {
  const errors: string[] = [];
  const def = entry.definition;
  const expectedSide =
    def.type === "shader" ||
    def.type === "resourcepack" ||
    entry.defaultType === "shader" ||
    entry.defaultType === "resourcepack"
      ? "client"
      : def.side;

  if (typeof expectedSide === "string" && expectedSide !== artifact.side) {
    errors.push(
      `  ✗ [Pin Drift] ${entry.source}: descriptor side '${expectedSide}' differs from pack.lock.json '${artifact.side}'. Run 'lampasctl resolve'.`,
    );
  }

  const descOptional = def.optional === true;
  const lockOptional = artifact.optional === true;
  if (descOptional !== lockOptional) {
    errors.push(
      `  ✗ [Pin Drift] ${entry.source}: descriptor optional '${descOptional}' differs from pack.lock.json '${lockOptional}'. Run 'lampasctl resolve'.`,
    );
  }

  const descProvider =
    def.provider && typeof def.provider === "object"
      ? (def.provider as Record<string, unknown>)
      : undefined;
  const descType = typeof descProvider?.type === "string" ? descProvider.type : undefined;
  const lockProvider = artifact.provider;

  if (!descProvider || !descType) {
    errors.push(
      `  ✗ [Pin Drift] ${entry.source}: descriptor is missing [provider].type; cannot verify against pack.lock.json.`,
    );
    return errors;
  }

  if (descType !== lockProvider?.type) {
    errors.push(
      `  ✗ [Pin Drift] ${entry.source}: provider type '${descType}' differs from pack.lock.json '${lockProvider?.type ?? "unknown"}'. Run 'lampasctl resolve'.`,
    );
    return errors;
  }

  if (descType === "modrinth") {
    if (descProvider.project_id !== lockProvider.projectId) {
      errors.push(
        `  ✗ [Pin Drift] ${entry.source}: Modrinth project_id '${String(descProvider.project_id)}' differs from pack.lock.json '${String(lockProvider.projectId)}'. Run 'lampasctl resolve'.`,
      );
    }
    if (descProvider.version_id !== lockProvider.versionId) {
      errors.push(
        `  ✗ [Pin Drift] ${entry.source}: Modrinth version_id '${String(descProvider.version_id)}' differs from pack.lock.json '${String(lockProvider.versionId)}'. Run 'lampasctl resolve'.`,
      );
    }
  } else if (descType === "curseforge") {
    if (descProvider.project_id !== lockProvider.projectId) {
      errors.push(
        `  ✗ [Pin Drift] ${entry.source}: CurseForge project_id '${String(descProvider.project_id)}' differs from pack.lock.json '${String(lockProvider.projectId)}'. Run 'lampasctl resolve'.`,
      );
    }
    if (descProvider.file_id !== lockProvider.fileId) {
      errors.push(
        `  ✗ [Pin Drift] ${entry.source}: CurseForge file_id '${String(descProvider.file_id)}' differs from pack.lock.json '${String(lockProvider.fileId)}'. Run 'lampasctl resolve'.`,
      );
    }
  } else if (descType === "lampas") {
    if (descProvider.file !== lockProvider.file) {
      errors.push(
        `  ✗ [Pin Drift] ${entry.source}: Lampas file '${String(descProvider.file)}' differs from pack.lock.json '${String(lockProvider.file)}'. Run 'lampasctl resolve'.`,
      );
    }
  } else if (descType === "direct") {
    if (descProvider.url !== artifact.downloadUrl) {
      errors.push(
        `  ✗ [Pin Drift] ${entry.source}: direct url '${String(descProvider.url)}' differs from pack.lock.json '${artifact.downloadUrl}'. Run 'lampasctl resolve'.`,
      );
    }
    const descSha =
      typeof descProvider.sha256 === "string" ? descProvider.sha256.toLowerCase() : undefined;
    if (descSha !== artifact.sha256.toLowerCase()) {
      errors.push(
        `  ✗ [Pin Drift] ${entry.source}: direct sha256 '${String(descProvider.sha256)}' differs from pack.lock.json '${artifact.sha256}'. Run 'lampasctl resolve'.`,
      );
    }
    if (descProvider.filename !== undefined && descProvider.filename !== artifact.filename) {
      errors.push(
        `  ✗ [Pin Drift] ${entry.source}: direct filename '${String(descProvider.filename)}' differs from pack.lock.json '${artifact.filename}'. Run 'lampasctl resolve'.`,
      );
    }
    if (descProvider.size !== undefined && descProvider.size !== artifact.size) {
      errors.push(
        `  ✗ [Pin Drift] ${entry.source}: direct size '${String(descProvider.size)}' differs from pack.lock.json '${artifact.size}'. Run 'lampasctl resolve'.`,
      );
    }
    if (
      typeof descProvider.sha1 === "string" &&
      descProvider.sha1.toLowerCase() !== (artifact.sha1 ?? "").toLowerCase()
    ) {
      errors.push(
        `  ✗ [Pin Drift] ${entry.source}: direct sha1 '${descProvider.sha1}' differs from pack.lock.json '${artifact.sha1 ?? "unset"}'. Run 'lampasctl resolve'.`,
      );
    }
  }

  return errors;
}

export async function validatePack(options: ValidateOptions): Promise<boolean> {
  const packTomlPath = path.join(options.packDir, "pack.toml");
  if (!fs.existsSync(packTomlPath)) {
    console.error(`[Validate Error] pack.toml missing at ${packTomlPath}`);
    return false;
  }

  const packConfig = parseTomlFile<PackConfig>(packTomlPath);
  let blacklistRules: ReturnType<typeof parsePackBlacklistRules>;
  try {
    blacklistRules = parsePackBlacklistRules(packConfig, "pack.toml");
  } catch (err: any) {
    console.error(`  ✗ [Invalid Blacklist] ${err.message}`);
    return false;
  }
  let holdRules: ReturnType<typeof parsePackHoldRules>;
  try {
    holdRules = parsePackHoldRules(packConfig, "pack.toml");
  } catch (err: any) {
    console.error(`  ✗ [Invalid Hold] ${err.message}`);
    return false;
  }
  console.log(`[Validator] Validating ${packConfig.pack.name} v${packConfig.pack.version}...`);

  let loaderDef: LoaderDefinition;
  try {
    loaderDef = validateLoaderDefinition(packConfig.pack?.minecraft, packConfig.loader);
  } catch (err: any) {
    console.error(`  ✗ [Invalid Loader] ${err.message}`);
    return false;
  }

  try {
    readPackPortalBaseUrl(packConfig);
  } catch (err: any) {
    console.error(`  ✗ [Invalid Portal] ${err.message}`);
    return false;
  }

  if (!fs.existsSync(options.lockFile)) {
    console.error(
      `[Validate Error] Lock file missing at ${options.lockFile}. Run 'lampasctl resolve' first.`,
    );
    return false;
  }

  const lock = readJsonFile<PackLock>(options.lockFile);

  let hasErrors = false;

  const parsedDescriptors: ParsedDescriptor[] = [];
  const descriptorIds = new Set<string>();
  const invalidIdentitySources = new Set<string>();

  for (const { directory, defaultType } of DESCRIPTOR_DIRS) {
    const artifactDir = path.join(options.packDir, directory);
    if (!fs.existsSync(artifactDir)) continue;

    for (const file of fs
      .readdirSync(artifactDir)
      .filter((name) => name.endsWith(".toml"))
      .sort()) {
      const id = path.basename(file, ".toml");
      const source = `pack/${directory}/${file}`;
      if (descriptorIds.has(id)) {
        console.error(
          `  ✗ [Duplicate Descriptor] ${source} collides with another descriptor named '${id}'.`,
        );
        hasErrors = true;
      }
      descriptorIds.add(id);

      try {
        const definition = parseTomlFile<Record<string, unknown>>(path.join(artifactDir, file));
        try {
          validateDescriptorOptional(definition, defaultType, source);
        } catch (optErr: any) {
          console.error(`  ✗ [Invalid Optional] ${optErr.message}`);
          hasErrors = true;
        }
        parsedDescriptors.push({ id, directory, file, source, defaultType, definition });
      } catch (err: any) {
        console.error(`  ✗ [Invalid Artifact Definition] ${source}: ${err.message}`);
        hasErrors = true;
      }
    }
  }

  // Apply exact blacklist identities from descriptors and the lock before any optional network checks.
  if (blacklistRules.length > 0) {
    for (const entry of parsedDescriptors) {
      try {
        const target = blacklistTarget(entry.id, entry.definition.provider, "descriptor");
        if (logBlacklistMatches(blacklistRules, target, entry.source)) hasErrors = true;
      } catch (err: any) {
        console.error(`  ✗ [Invalid Provider Identity] ${entry.source}: ${err.message}`);
        invalidIdentitySources.add(entry.source);
        hasErrors = true;
      }
    }

    for (const [id, artifact] of Object.entries(lock.artifacts)) {
      const source = `pack.lock.json artifact '${id}'`;
      try {
        const target = blacklistTarget(id, artifact.provider, "lock");
        if (logBlacklistMatches(blacklistRules, target, source)) hasErrors = true;
      } catch (err: any) {
        console.error(`  ✗ [Invalid Provider Identity] ${source}: ${err.message}`);
        hasErrors = true;
      }
    }
  }

  // A hold names a descriptor by exact file name; one that names none is a typo that would hold nothing.
  if (holdRules.length > 0) {
    const holdDescriptorIds = new Set<string>();
    for (const entry of parsedDescriptors) {
      if ((HOLD_DESCRIPTOR_DIRS as readonly string[]).includes(entry.directory)) {
        holdDescriptorIds.add(entry.id);
      }
    }
    for (const rule of unmatchedHolds(holdRules, holdDescriptorIds)) {
      console.error(
        `  ✗ [Unknown Hold] pack.toml hold '${rule.mod_id}' names no descriptor under mods, shaderpacks, shaders or resourcepacks (exact, case-sensitive file name).`,
      );
      hasErrors = true;
    }
  }

  // Check lock consistency with pack.toml
  if (lock.minecraft !== packConfig.pack.minecraft) {
    console.error(
      `  ✗ [Lock Mismatch] pack.lock.json was generated for Minecraft ${lock.minecraft}, but pack.toml requires ${packConfig.pack.minecraft}. Regenerate the lock before publishing.`,
    );
    hasErrors = true;
  }

  if (
    !lock.loader ||
    lock.loader.type !== loaderDef.type ||
    lock.loader.version !== loaderDef.version
  ) {
    console.error(
      `  ✗ [Lock Mismatch] pack.lock.json was generated for Fabric Loader ${lock.loader?.version ?? "unknown"}, but pack.toml requires ${loaderDef.version}. Regenerate the lock before publishing.`,
    );
    hasErrors = true;
  }

  // Validate Fabric Meta compatibility
  if (options.checkFabricMeta !== false) {
    try {
      await verifyFabricLoaderCompatibility(packConfig.pack.minecraft, loaderDef.version);
      console.log(
        `  ✓ [Loader Verified] Fabric Loader ${loaderDef.version} is compatible with Minecraft ${packConfig.pack.minecraft}`,
      );
    } catch (err: any) {
      console.error(`  ✗ ${err.message}`);
      hasErrors = true;
    }
  }

  // Check that every descriptor has a matching lock entry with no source-pin drift
  for (const entry of parsedDescriptors) {
    const artifact = lock.artifacts[entry.id];
    if (!artifact) {
      console.error(
        `  ✗ [Missing from Lock] ${entry.source} is defined in pack/${entry.directory} but missing from pack.lock.json! Run 'lampasctl resolve'.`,
      );
      hasErrors = true;
      continue;
    }
    if (!invalidIdentitySources.has(entry.source)) {
      const driftErrors = checkDescriptorLockPinDrift(entry, artifact);
      for (const msg of driftErrors) {
        console.error(msg);
        hasErrors = true;
      }
    }
  }

  // Check for orphan lock entries whose descriptor TOML was removed
  if (options.checkOrphanLockEntries !== false) {
    for (const id of Object.keys(lock.artifacts)) {
      if (!descriptorIds.has(id)) {
        console.error(
          `  ✗ [Stale Lock Entry] pack.lock.json artifact '${id}' has no descriptor in mods/, resourcepacks/, shaderpacks/, or shaders/. Run 'lampasctl resolve'.`,
        );
        hasErrors = true;
      }
    }
  }

  // Verify staged local files for `lampas` artifacts (custom resource packs, shader packs, and
  // mod jars when checkModMetadata is off; mod jars with checkModMetadata on are verified by
  // checkPackModMetadata via obtainArtifactJar).
  const shouldCheckStagedFiles = options.checkStagedFiles ?? options.checkModMetadata !== false;
  if (shouldCheckStagedFiles) {
    const packRoot = path.resolve(options.packDir);
    for (const [id, artifact] of Object.entries(lock.artifacts)) {
      if (artifact.provider?.type !== "lampas") continue;
      const targetDir =
        artifact.targetDir ||
        (artifact.artifactType === "shader"
          ? "shaderpacks"
          : artifact.artifactType === "resourcepack"
            ? "resourcepacks"
            : "mods");
      const isModJar = targetDir === "mods" && artifact.filename.toLowerCase().endsWith(".jar");
      if (isModJar && options.checkModMetadata !== false) continue;
      if (!artifact.provider.file) {
        console.error(
          `  ✗ [Missing Staged File] '${id}' has no lampas file path in pack.lock.json.`,
        );
        hasErrors = true;
        continue;
      }
      const stagedPath = path.resolve(packRoot, artifact.provider.file);
      if (stagedPath !== packRoot && !stagedPath.startsWith(packRoot + path.sep)) {
        console.error(
          `  ✗ [Invalid Staged File] '${id}' path '${artifact.provider.file}' escapes pack directory.`,
        );
        hasErrors = true;
        continue;
      }
      if (!fs.existsSync(stagedPath)) {
        console.error(
          `  ✗ [Missing Staged File] pack/${artifact.provider.file} (for '${id}') does not exist on disk. Stage the file or run 'lampasctl resolve'.`,
        );
        hasErrors = true;
        continue;
      }
      const hashes = await computeFileHashesStreaming(stagedPath);
      if (hashes.sha256 !== artifact.sha256.toLowerCase() || hashes.size !== artifact.size) {
        console.error(
          `  ✗ [Staged File Mismatch] pack/${artifact.provider.file} (for '${id}') differs from pack.lock.json (disk ${hashes.sha256.slice(0, 12)}/${hashes.size}B vs lock ${artifact.sha256.slice(0, 12)}/${artifact.size}B). Run 'lampasctl resolve'.`,
        );
        hasErrors = true;
      }
    }
  }

  // Check that every lock entry has a valid sha256, size > 0, and valid optional field
  for (const [id, artifact] of Object.entries(lock.artifacts)) {
    if (!artifact.sha256 || artifact.sha256.length !== 64) {
      console.error(`  ✗ [Invalid Hash] Artifact '${id}' has invalid SHA-256: ${artifact.sha256}`);
      hasErrors = true;
    }
    if (!artifact.size || artifact.size <= 0) {
      console.error(`  ✗ [Invalid Size] Artifact '${id}' has non-positive size: ${artifact.size}`);
      hasErrors = true;
    }
    if (artifact.optional !== undefined && typeof artifact.optional !== "boolean") {
      console.error(
        `  ✗ [Invalid Optional] pack.lock.json artifact '${id}': 'optional' must be a boolean.`,
      );
      hasErrors = true;
    } else if (artifact.optional === true) {
      const targetDir =
        artifact.targetDir ||
        (artifact.artifactType === "shader"
          ? "shaderpacks"
          : artifact.artifactType === "resourcepack"
            ? "resourcepacks"
            : "mods");
      const artifactType =
        artifact.artifactType ||
        (targetDir === "shaderpacks"
          ? "shader"
          : targetDir === "resourcepacks"
            ? "resourcepack"
            : "mod");
      if (artifact.side !== "client") {
        console.error(
          `  ✗ [Invalid Optional] pack.lock.json artifact '${id}': 'optional = true' is only valid when side is 'client' (got '${artifact.side}').`,
        );
        hasErrors = true;
      }
      if (artifactType !== "mod") {
        console.error(
          `  ✗ [Invalid Optional] pack.lock.json artifact '${id}': 'optional = true' is only valid for mods (got '${artifactType}').`,
        );
        hasErrors = true;
      }
    }
  }

  // Check launcher play configuration
  if (packConfig.launcher?.play) {
    const { auto_connect, server } = packConfig.launcher.play;
    if (auto_connect && (!server || !isValidServerAddress(server))) {
      console.error(
        `  ✗ [Invalid Play Config] auto_connect is true but server is missing or invalid: '${server || ""}'`,
      );
      hasErrors = true;
    }
    if (server && !isValidServerAddress(server)) {
      console.error(`  ✗ [Invalid Server Address] server '${server}' is malformed.`);
      hasErrors = true;
    }
  }

  // Check dual-delivery conflict
  const launcherRequiredPacks = packConfig.launcher?.resourcepacks?.required || [];
  const serverResourcePack = packConfig.server?.resourcepack || packConfig.server?.resource_pack;
  if (serverResourcePack?.artifact && launcherRequiredPacks.includes(serverResourcePack.artifact)) {
    console.error(
      `  ✗ [Dual-Delivery Conflict] Resource pack '${serverResourcePack.artifact}' is configured for both launcher-local and server-resource-pack delivery. Choose one delivery mechanism.`,
    );
    hasErrors = true;
  }

  // Check launcher required resource packs
  if (packConfig.launcher?.resourcepacks?.required) {
    for (const packId of packConfig.launcher.resourcepacks.required) {
      const artifact = lock.artifacts[packId];
      if (!artifact) {
        console.error(
          `  ✗ [Missing Required Resource Pack] Required resource pack '${packId}' was not found in pack.lock.json.`,
        );
        hasErrors = true;
      } else {
        const artifactType =
          artifact.artifactType ||
          (artifact.targetDir === "resourcepacks" ? "resourcepack" : "mod");
        if (artifactType !== "resourcepack") {
          console.error(
            `  ✗ [Invalid Artifact Type] Artifact '${packId}' is configured as a required resource pack but has type '${artifactType}'.`,
          );
          hasErrors = true;
        }
        if (artifact.side !== "client" && artifact.side !== "both") {
          console.error(
            `  ✗ [Invalid Side] Artifact '${packId}' is configured as a required resource pack but is not available to client (side='${artifact.side}').`,
          );
          hasErrors = true;
        }
        const targetDir = artifact.targetDir || "resourcepacks";
        if (targetDir !== "resourcepacks") {
          console.error(
            `  ✗ [Invalid Target Dir] Artifact '${packId}' is configured as a required resource pack but targetDir '${targetDir}' must be 'resourcepacks'.`,
          );
          hasErrors = true;
        }
        if (!artifact.sha256 || !/^[0-9a-fA-F]{64}$/.test(artifact.sha256)) {
          console.error(
            `  ✗ [Invalid Hash] Required resource pack '${packId}' has invalid SHA-256: '${artifact.sha256}'.`,
          );
          hasErrors = true;
        }
      }
    }
  }

  // Check server resourcepack configuration
  if (serverResourcePack?.artifact) {
    const packId = serverResourcePack.artifact;
    const artifact = lock.artifacts[packId];
    if (!artifact) {
      console.error(
        `  ✗ [Missing Server Resource Pack] Server resource pack '${packId}' was not found in pack.lock.json.`,
      );
      hasErrors = true;
    } else {
      const artifactType =
        artifact.artifactType || (artifact.targetDir === "resourcepacks" ? "resourcepack" : "mod");
      if (artifactType !== "resourcepack") {
        console.error(
          `  ✗ [Invalid Artifact Type] Artifact '${packId}' is configured as server resource pack but has type '${artifactType}'.`,
        );
        hasErrors = true;
      }
      const targetDir = artifact.targetDir || "resourcepacks";
      if (targetDir !== "resourcepacks") {
        console.error(
          `  ✗ [Invalid Target Dir] Artifact '${packId}' is configured as server resource pack but targetDir '${targetDir}' must be 'resourcepacks'.`,
        );
        hasErrors = true;
      }
      if (!artifact.sha1 || !/^[0-9a-fA-F]{40}$/.test(artifact.sha1)) {
        console.error(
          `  ✗ [Missing SHA-1] Server resource pack '${packId}' requires a valid 40-character SHA-1 hash for Minecraft dedicated server.`,
        );
        hasErrors = true;
      }
      if (!artifact.sha256 || !/^[0-9a-fA-F]{64}$/.test(artifact.sha256)) {
        console.error(
          `  ✗ [Invalid SHA-256] Server resource pack '${packId}' has invalid SHA-256: '${artifact.sha256}'.`,
        );
        hasErrors = true;
      }
    }
  }

  // Client manifest file list, built the way buildManifests builds it. Policy drives the
  // protected-path check and the config-patch ownership check.
  let clientManifestFiles: any[] | undefined;
  try {
    const staticFiles: Array<{ path: string; origin: "common" | "client" }> = [];
    for (const origin of ["common", "client"] as const) {
      const fullDir = path.join(options.packDir, origin);
      if (fs.existsSync(fullDir)) {
        const walk = (cur: string) => {
          for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
            const full = path.join(cur, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile()) {
              staticFiles.push({ path: path.relative(fullDir, full).replace(/\\/g, "/"), origin });
            }
          }
        };
        walk(fullDir);
      }
    }

    // Same rules as buildManifests: [client].preserve applies to pack/client and pack/common files in
    // the client manifest; seed files (options.txt, servers.dat) are PRESERVE only from pack/client.
    const clientPreserve = validateClientPreserveList(packConfig.client?.preserve, staticFiles);
    const files: any[] = staticFiles.map((file) => {
      let policy: FilePolicy;
      if (file.origin === "client") {
        policy = clientStaticFilePolicy(file.path, clientPreserve);
      } else {
        policy = commonStaticFilePolicy(file.path, clientPreserve);
      }
      return { path: file.path, policy };
    });

    // Mod artifacts as buildManifests lists them: client or both sides, excluding the server resource pack.
    const srpArtifactId = serverResourcePack?.artifact;
    for (const [modId, art] of Object.entries(lock.artifacts)) {
      if (srpArtifactId && modId === srpArtifactId) continue;
      if (art.side !== "client" && art.side !== "both") continue;
      const targetDir =
        art.targetDir ||
        (art.artifactType === "shader"
          ? "shaderpacks"
          : art.artifactType === "resourcepack"
            ? "resourcepacks"
            : "mods");
      files.push({ path: `${targetDir}/${art.filename}`, policy: "MANAGED" });
    }
    validateClientFilePaths(files);
    validateProtectedClientFiles(files);
    clientManifestFiles = files;
  } catch (err: any) {
    console.error(`  ✗ [Invalid Client Files] ${err.message}`);
    hasErrors = true;
  }

  // Check config patches if present
  const patchesFile = path.join(options.packDir, "config-patches", "client.json");
  if (clientManifestFiles && fs.existsSync(patchesFile)) {
    try {
      const raw = readJsonFile<any>(patchesFile);
      // warn: false, because computeManifests below validates the same patches and prints the warnings.
      validateConfigPatches(raw, clientManifestFiles, { warn: false });
    } catch (err: any) {
      console.error(`  ✗ [Invalid Config Patches] ${err.message}`);
      hasErrors = true;
    }
  }

  // Assemble the manifests in memory so validate applies the Portal and launcher rules that manifest applies.
  if (!hasErrors) {
    try {
      await computeManifests({
        packDir: options.packDir,
        lockFile: options.lockFile,
        checkFabricMeta: false,
      });
    } catch (err: any) {
      console.error(`  ✗ [Invalid Manifest] ${err.message}`);
      hasErrors = true;
    }
  }

  // Fabric Loader refuses to start on unmet depends and matching breaks, and loads only one of several
  // jars with the same mod ID, so check each side's jars (nested jar-in-jar mods included) as it would.
  if (!hasErrors && options.checkModMetadata !== false) {
    const issues = await checkPackModMetadata({ packDir: options.packDir, packConfig, lock });
    if (issues > 0) hasErrors = true;
  }

  if (hasErrors) {
    console.error("\n[Validation Failed] Pack contains errors.");
    return false;
  }

  console.log(
    `\n[Validation Passed] All ${Object.keys(lock.artifacts).length} artifacts and definitions are valid!`,
  );
  return true;
}
