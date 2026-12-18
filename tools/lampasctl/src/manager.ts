import * as fs from "node:fs";
import * as path from "node:path";
import * as fflate from "fflate";
import {
  blobCachePath,
  canonicalizeRelativePath,
  computeBufferHashes,
  parseTomlFile,
  withAbortTimeout,
  writeTomlFile,
  writeJsonFile,
  readJsonFile,
} from "./utils";
import { MODRINTH_API, modrinthFetch } from "./modrinth-http";
import { resolvePack } from "./resolver";
import { buildManifests } from "./manifest";
import { readModJar } from "./mod-metadata";
import { USER_AGENT } from "./providers";
import {
  CURSEFORGE_FABRIC_LOADER_TYPE,
  CURSEFORGE_MINECRAFT_GAME_ID,
  CURSEFORGE_MODS_CLASS_ID,
  CurseForgeClient,
  type CurseForgeFile,
} from "./curseforge";
import type { ModDefinition, PackConfig, PackLock } from "./types";

export interface AddModOptions {
  packDir: string;
  query: string;
  side?: "client" | "server" | "both";
  optional?: boolean;
  provider?: "modrinth" | "curseforge" | "lampas" | "direct";
  versionId?: string;
  depth?: number;
  /** Descriptor id for a direct URL. */
  id?: string;
  /** Expected SHA-256 of a direct URL download. */
  sha256?: string;
}

const HTTP_URL_PATTERN = /^https?:\/\//i;
const PROJECT_SITE_DOMAINS = ["modrinth.com", "curseforge.com"];
const DIRECT_URL_RULE =
  "Direct URLs must be https and point at a .jar file (other artifact types need a hand-written descriptor).";

/** True for an http(s) query that the direct branch handles: `--provider direct`, or no provider and a host that is not a Modrinth or CurseForge project site (cdn.modrinth.com is direct). */
function isDirectUrlQuery(query: string, provider: AddModOptions["provider"]): boolean {
  if (!HTTP_URL_PATTERN.test(query)) return false;
  if (provider === "direct") return true;
  if (provider !== undefined) return false;
  let host: string;
  try {
    host = new URL(query).hostname.toLowerCase();
  } catch {
    // Unparseable: the direct branch reports it.
    return true;
  }
  // cdn.modrinth.com serves the jar itself, so it stays on the direct branch.
  if (host === "cdn.modrinth.com") return true;
  return !PROJECT_SITE_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** Returns the decoded file name of a direct URL, or throws unless it is https, has no credentials, and ends in .jar. */
function directJarFilename(url: string): string {
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {
    parsed = undefined;
  }
  if (!parsed || parsed.protocol !== "https:") throw new Error(DIRECT_URL_RULE);
  if (parsed.username || parsed.password) {
    throw new Error("Direct URLs must not contain a username or password.");
  }

  let filename: string;
  try {
    filename = decodeURIComponent(parsed.pathname.split("/").pop() ?? "");
  } catch {
    throw new Error(DIRECT_URL_RULE);
  }
  if (!filename.toLowerCase().endsWith(".jar")) throw new Error(DIRECT_URL_RULE);
  if (/[/\\]/.test(filename)) {
    throw new Error("Direct URL file name must not contain '/' or '\\'.");
  }
  let canonical: string | undefined;
  try {
    canonical = canonicalizeRelativePath(`mods/${filename}`);
  } catch {
    canonical = undefined;
  }
  if (canonical !== `mods/${filename}`) {
    throw new Error(`Direct URL file name '${filename}' is not a valid pack file name.`);
  }
  return filename;
}

/** The `name` in the jar's fabric.mod.json, or undefined when the jar or the file cannot be read. */
function readFabricModName(jar: Uint8Array): string | undefined {
  try {
    const metadata = fflate.unzipSync(jar, {
      filter: (file) => file.name === "fabric.mod.json",
    })["fabric.mod.json"];
    if (!metadata) return undefined;
    const name = JSON.parse(new TextDecoder("utf-8").decode(metadata))?.name;
    return typeof name === "string" && name.trim() !== "" ? name.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Throws when pack/mods already has a descriptor for `id` or for its `-`/`_` variant. The one
 * exception is the exact `<id>.toml` direct descriptor, which `add` updates in place.
 */
function assertNoIdCollision(modsDir: string, id: string): void {
  if (!fs.existsSync(modsDir)) return;
  const variants = new Set([id, id.replace(/_/g, "-"), id.replace(/-/g, "_")]);
  for (const file of fs.readdirSync(modsDir)) {
    if (!file.endsWith(".toml")) continue;
    const stem = path.basename(file, ".toml");
    if (!variants.has(stem.toLowerCase())) continue;
    const existing = parseTomlFile<ModDefinition>(path.join(modsDir, file));
    if (stem === id && existing.provider?.type === "direct") continue;
    throw new Error(
      `pack/mods/${stem}.toml already exists (${existing.provider?.type ?? "unknown"} provider). Pass --id ${stem} to replace it, or another --id to add a separate descriptor.`,
    );
  }
}

/**
 * Adds a mod from an https .jar URL. Downloads the file, pins its SHA-256 and writes a direct
 * descriptor. The bytes go into the blob cache so `resolve` does not download them again.
 */
async function addDirectUrlMod(options: AddModOptions, url: string): Promise<void> {
  const modsDir = path.join(options.packDir, "mods");
  const filename = directJarFilename(url);

  if (options.versionId?.trim()) {
    throw new Error("--version does not apply to a direct URL.");
  }
  if (options.sha256 !== undefined && !/^[0-9a-fA-F]{64}$/.test(options.sha256)) {
    throw new Error("--sha256 must be a 64-character hex SHA-256 digest.");
  }
  if (options.id !== undefined && !/^[a-z0-9][a-z0-9_-]*$/.test(options.id)) {
    throw new Error("--id must be lowercase letters, digits, '-' or '_'.");
  }

  console.log(`[Artifact Manager] Downloading '${url}' to pin its SHA-256...`);
  const bytes = await withAbortTimeout(
    `downloading ${url}`,
    async (signal) => {
      const response = await fetch(url, { signal, headers: { "User-Agent": USER_AGENT } });
      if (!response.ok) {
        throw new Error(`Download of ${url} returned HTTP ${response.status}.`);
      }
      return Buffer.from(await response.arrayBuffer());
    },
    180_000,
  );
  const hashes = computeBufferHashes(bytes);
  if (options.sha256 !== undefined && options.sha256.toLowerCase() !== hashes.sha256) {
    throw new Error(
      `Downloaded file sha256 ${hashes.sha256} does not match --sha256 ${options.sha256}.`,
    );
  }

  const node = readModJar(bytes, filename);
  if (node.error) {
    throw new Error(`Downloaded file from ${url} is not a readable jar (${node.error}).`);
  }
  const fabricName = readFabricModName(bytes);

  const stem = filename.replace(/\.jar$/i, "");
  const sanitize = (value: string) => value.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  let modId: string;
  if (options.id !== undefined) {
    modId = options.id;
  } else {
    const fabricId = node.mod?.id;
    if (!fabricId) {
      throw new Error(
        `'${filename}' has no fabric.mod.json; pass --id <id> to name its descriptor.`,
      );
    }
    modId = sanitize(fabricId);
    assertNoIdCollision(modsDir, modId);
  }

  const tomlPath = path.join(modsDir, `${modId}.toml`);
  const existing = fs.existsSync(tomlPath) ? parseTomlFile<ModDefinition>(tomlPath) : undefined;
  const name = existing?.name || fabricName || stem;
  const targetSide = options.side ?? existing?.side ?? "both";
  if (options.optional && existing?.type && existing.type !== "mod") {
    throw new Error(
      `--optional is only allowed for mod artifacts (existing descriptor '${modId}' has type '${existing.type}').`,
    );
  }
  const optional =
    options.optional || (existing?.optional === true && targetSide === "client") ? true : undefined;

  const cacheDir = path.resolve(path.dirname(options.packDir), ".lampas", "cache", "sha256");
  const cachePath = blobCachePath(cacheDir, hashes.sha256);
  os_ensure_dir(path.dirname(cachePath));
  fs.writeFileSync(cachePath, bytes);

  const def: ModDefinition = {
    name,
    side: targetSide,
    ...(existing?.type ? { type: existing.type } : {}),
    ...(optional ? { optional: true } : {}),
    ...(existing?.notes !== undefined ? { notes: existing.notes } : {}),
    provider: {
      type: "direct",
      url,
      sha256: hashes.sha256,
      filename,
      size: hashes.size,
    },
  };
  writeTomlFile(tomlPath, def);

  const sideNote = options.side
    ? "(explicit)"
    : existing?.side
      ? "(kept from descriptor)"
      : "(default)";
  console.log(`\n✓ [Added Direct Mod] ${name} (${modId})`);
  console.log(`   URL:      ${url}`);
  console.log(`   File:     ${filename}`);
  console.log(`   SHA-256:  ${hashes.sha256}`);
  console.log(`   Side:     ${targetSide} ${sideNote}`);
  if (optional) {
    console.log(`   Optional: true`);
  }
  if (existing && existing.provider?.type !== "direct") {
    console.log(`   Replaced: ${modId}.toml (was a ${existing.provider?.type} descriptor)`);
  }
  console.log(`   Saved to: ${tomlPath}\n`);
}

export interface RemoveModOptions {
  packDir: string;
  modId: string;
}

/** Maps each installed mod's slug and provider project ID (lowercased) to its display name. */
export function getExistingModIdentifiers(modsDir: string): Map<string, string> {
  const ids = new Map<string, string>();
  if (!fs.existsSync(modsDir)) return ids;

  const files = fs.readdirSync(modsDir).filter((f) => f.endsWith(".toml"));
  for (const file of files) {
    const slug = path.basename(file, ".toml");
    ids.set(slug.toLowerCase(), slug);

    try {
      const def = parseTomlFile<ModDefinition>(path.join(modsDir, file));
      const name = def.name || slug;
      ids.set(slug.toLowerCase(), name);
      if (def.provider?.type === "modrinth") {
        if (def.provider.project_id) ids.set(def.provider.project_id.toLowerCase(), name);
      } else if (def.provider?.type === "curseforge") {
        ids.set(String(def.provider.project_id), name);
      }
    } catch {}
  }
  return ids;
}

/** Re-reads pack/mods/ after installing a dependency so later lines show its name. */
function refreshExistingModIdentifiers(
  ids: Map<string, string>,
  modsDir: string,
  installedId: string,
): void {
  for (const [id, name] of getExistingModIdentifiers(modsDir)) ids.set(id, name);
  if (!ids.has(installedId)) ids.set(installedId, installedId);
}

function detectModSide(
  projData: { client_side?: string; server_side?: string },
  explicitSide?: "client" | "server" | "both",
): "client" | "server" | "both" {
  if (explicitSide) return explicitSide;

  const client = (projData.client_side || "").toLowerCase();
  const server = (projData.server_side || "").toLowerCase();

  if (server === "unsupported") {
    return "client";
  }
  if (client === "unsupported") {
    return "server";
  }
  return "both";
}

export async function addMod(options: AddModOptions) {
  if (options.optional && options.side !== "client") {
    throw new Error("--optional is only allowed with --side client.");
  }
  if (
    (options.id !== undefined || options.sha256 !== undefined) &&
    !isDirectUrlQuery(options.query.trim(), options.provider)
  ) {
    throw new Error("--id and --sha256 apply only to a direct .jar URL.");
  }

  const packConfigFile = path.join(options.packDir, "pack.toml");
  const modsDir = path.join(options.packDir, "mods");
  const customDir = path.join(options.packDir, "custom");

  if (!fs.existsSync(packConfigFile)) {
    throw new Error(`pack.toml not found at ${packConfigFile}`);
  }

  const packConfig = parseTomlFile<PackConfig>(packConfigFile);
  const targetMc = packConfig.pack.minecraft;
  const targetLoader = packConfig.loader.type;
  const side = options.side || "both";
  const depth = options.depth || 0;

  os_ensure_dir(modsDir);
  os_ensure_dir(customDir);

  let rawQuery = options.query.trim();
  let explicitVersion = options.versionId?.trim();

  if (options.provider === "direct" && !HTTP_URL_PATTERN.test(rawQuery)) {
    throw new Error("--provider direct needs an https URL to a .jar file.");
  }

  // 1. Handle local file paths
  if (rawQuery.endsWith(".jar") && fs.existsSync(rawQuery)) {
    const filename = path.basename(rawQuery);
    const dest = path.join(customDir, filename);
    fs.copyFileSync(rawQuery, dest);

    const modId = filename
      .replace(/\.jar$/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "_");
    const tomlPath = path.join(modsDir, `${modId}.toml`);

    const def: ModDefinition = {
      name: filename.replace(/\.jar$/i, ""),
      side,
      ...(options.optional ? { optional: true } : {}),
      provider: {
        type: "lampas",
        file: `custom/${filename}`,
      },
    };

    writeTomlFile(tomlPath, def);
    console.log(`✓ [Added Custom Mod] ${filename} -> ${tomlPath}`);
  } else if (isDirectUrlQuery(rawQuery, options.provider)) {
    // 1b. Direct https URL to a .jar file
    await addDirectUrlMod(options, rawQuery);
  } else {
    let query = rawQuery;
    let detectedProvider: "modrinth" | "curseforge" | undefined;

    // 2. Parse URL patterns
    if (query.includes("modrinth.com/version/")) {
      detectedProvider = "modrinth";
      // Direct version URL: https://modrinth.com/version/{version_id}
      const versionIdFromUrl = query.split("modrinth.com/version/")[1].split("?")[0].split("/")[0];
      explicitVersion = versionIdFromUrl;
      const vRes = await modrinthFetch(`${MODRINTH_API}/version/${versionIdFromUrl}`);
      if (vRes.ok) {
        const vData = await vRes.json();
        query = vData.project_id;
        explicitVersion = vData.id;
      }
    } else if (
      query.includes("modrinth.com/mod/") ||
      query.includes("modrinth.com/plugin/") ||
      query.includes("modrinth.com/datapack/") ||
      query.includes("modrinth.com/shader/") ||
      query.includes("modrinth.com/resourcepack/") ||
      query.includes("modrinth.com/project/")
    ) {
      detectedProvider = "modrinth";
      const match = query.match(
        /modrinth\.com\/(?:mod|plugin|datapack|shader|resourcepack|project)\/([^/?#]+)(?:\/version\/([^/?#]+))?/,
      );
      if (match) {
        query = match[1];
        if (match[2]) {
          explicitVersion = match[2];
        }
      }
    } else if (query.includes("curseforge.com/minecraft/mc-mods/")) {
      detectedProvider = "curseforge";
      const afterMod = query.split("curseforge.com/minecraft/mc-mods/")[1].split("?")[0];
      const segments = afterMod.split("/").filter(Boolean);
      query = segments[0];
      if (segments.length >= 3 && segments[1] === "files" && segments[2]) {
        explicitVersion = segments[2];
      }
    }

    // 3. Parse inline version syntax if not already set (e.g. slug@version, slug:version, slug==version)
    if (!explicitVersion) {
      if (query.includes("@")) {
        const parts = query.split("@");
        query = parts[0];
        explicitVersion = parts[1];
      } else if (query.includes("==")) {
        const parts = query.split("==");
        query = parts[0];
        explicitVersion = parts[1];
      } else if (
        query.includes(":") &&
        !query.startsWith("http://") &&
        !query.startsWith("https://")
      ) {
        const parts = query.split(":");
        query = parts[0];
        explicitVersion = parts[1];
      }
    }

    const providerType = options.provider || detectedProvider || "modrinth";

    if (providerType === "modrinth") {
      const indent = "  ".repeat(depth);
      const verDisplay = explicitVersion ? ` (Version: ${explicitVersion})` : "";
      console.log(
        `${indent}[Artifact Manager] Querying Modrinth for '${query}'${verDisplay} (Target: MC ${targetMc}, ${targetLoader})...`,
      );

      // 1. Query project metadata (or direct version lookup if query is a version ID)
      let projRes = await modrinthFetch(`${MODRINTH_API}/project/${query}`);

      let directVersionData: any = null;

      // If project was not found by query, check if query is a direct version ID
      if (!projRes.ok) {
        const vRes = await modrinthFetch(`${MODRINTH_API}/version/${query}`);
        if (vRes.ok) {
          directVersionData = await vRes.json();
          explicitVersion = directVersionData.id;
          query = directVersionData.project_id;
          projRes = await modrinthFetch(`${MODRINTH_API}/project/${query}`);
        }
      }

      if (!projRes.ok) {
        throw new Error(`Modrinth project '${query}' not found (${projRes.status})`);
      }

      const projData = await projRes.json();
      const projectId = projData.id;
      const slug = projData.slug;
      const modName = projData.title;
      const projectType = projData.project_type || "mod";

      // Determine side and target directory
      if (options.optional && projectType !== "mod") {
        throw new Error(
          `--optional is only allowed for mod artifacts (got '${projectType}' for '${slug}').`,
        );
      }
      let targetSide = detectModSide(projData, options.side);
      let targetDir = modsDir;
      if (projectType === "shader") {
        targetSide = "client";
        targetDir = path.join(options.packDir, "shaderpacks");
      } else if (projectType === "resourcepack") {
        targetSide = "client";
        targetDir = path.join(options.packDir, "resourcepacks");
      }
      os_ensure_dir(targetDir);

      // 2. Query matching version
      let selectedVersion: any = directVersionData;

      if (!selectedVersion) {
        // Fetch all project versions
        const allVersRes = await modrinthFetch(`${MODRINTH_API}/project/${projectId}/version`);

        if (!allVersRes.ok) {
          throw new Error(`Failed to query versions for '${slug}' (${allVersRes.status})`);
        }

        const allVersions: any[] = await allVersRes.json();

        if (explicitVersion) {
          const needle = explicitVersion.toLowerCase();

          // 2a. Match exact ID first (e.g. base62 version ID)
          selectedVersion = allVersions.find((v) => v.id === explicitVersion);

          // 2b. Match by version_number, name, or filename with compatibility prioritization
          if (!selectedVersion) {
            const exactCandidates = allVersions.filter(
              (v) =>
                v.version_number?.toLowerCase() === needle ||
                v.name?.toLowerCase() === needle ||
                v.files?.some((f: any) => f.filename?.toLowerCase() === needle),
            );

            const fuzzyCandidates =
              exactCandidates.length > 0
                ? exactCandidates
                : allVersions.filter(
                    (v) =>
                      v.version_number?.toLowerCase().startsWith(needle) ||
                      v.name?.toLowerCase().includes(needle) ||
                      needle.startsWith(v.version_number?.toLowerCase() || ""),
                  );

            if (fuzzyCandidates.length > 0) {
              selectedVersion =
                fuzzyCandidates.find(
                  (v) =>
                    v.game_versions?.includes(targetMc) &&
                    v.loaders?.some((l: string) => l.toLowerCase() === targetLoader.toLowerCase()),
                ) ||
                fuzzyCandidates.find((v) =>
                  v.loaders?.some((l: string) => l.toLowerCase() === targetLoader.toLowerCase()),
                ) ||
                fuzzyCandidates.find((v) => v.game_versions?.includes(targetMc)) ||
                fuzzyCandidates[0];
            }
          }

          // 2c. Direct version lookup by ID if still not found
          if (!selectedVersion) {
            try {
              const directVerRes = await modrinthFetch(
                `${MODRINTH_API}/version/${explicitVersion}`,
              );
              if (directVerRes.ok) {
                selectedVersion = await directVerRes.json();
              }
            } catch {}
          }

          if (!selectedVersion) {
            const availableList = allVersions
              .slice(0, 6)
              .map(
                (v) => `  - ${v.version_number} (MC: ${v.game_versions?.join(", ")}) [ID: ${v.id}]`,
              )
              .join("\n");
            throw new Error(
              `Specified version '${explicitVersion}' not found for '${modName}' (${slug}).\nAvailable versions on Modrinth:\n${availableList}`,
            );
          }
        } else {
          if (projectType === "shader") {
            // Shaders are largely version-agnostic / Iris compatible
            const irisCompatible = allVersions.filter((v) =>
              v.loaders?.some((l: string) =>
                ["iris", "canvas", "optifine"].includes(l.toLowerCase()),
              ),
            );
            selectedVersion = irisCompatible[0] || allVersions[0];
          } else if (projectType === "resourcepack") {
            const mcCompatible = allVersions.filter((v) => v.game_versions?.includes(targetMc));
            selectedVersion = mcCompatible[0] || allVersions[0];
          } else {
            // Find latest compatible with target MC and Loader
            const compatibleVersions = allVersions.filter(
              (v) => v.game_versions?.includes(targetMc) && v.loaders?.includes(targetLoader),
            );

            if (compatibleVersions.length === 0) {
              const availableList = allVersions
                .slice(0, 6)
                .map(
                  (v) =>
                    `  - ${v.version_number} (MC: ${v.game_versions?.join(", ")}, Loaders: ${v.loaders?.join(", ")}) [ID: ${v.id}]`,
                )
                .join("\n");
              throw new Error(
                `No compatible version found for '${modName}' on Minecraft ${targetMc} (${targetLoader}).\n` +
                  `You can explicitly install a specific version with:\n` +
                  `  lampasctl add ${slug} --version <version_id_or_number>\n\n` +
                  `Available upstream versions:\n${availableList}`,
              );
            }

            selectedVersion = compatibleVersions[0];
          }
        }
      }

      const versionId: string = selectedVersion.id;
      const versionName: string =
        selectedVersion.name || selectedVersion.version_number || versionId;
      const versionNumber: string = selectedVersion.version_number || "";
      const primaryFile =
        selectedVersion.files?.find((f: any) => f.primary) || selectedVersion.files?.[0];
      const filename: string = primaryFile?.filename || versionName;
      const dependencies: Array<{
        project_id: string | null;
        version_id: string | null;
        dependency_type: string;
      }> = selectedVersion.dependencies || [];

      const tomlPath = path.join(targetDir, `${slug}.toml`);
      const def: ModDefinition = {
        name: modName,
        side: targetSide,
        type: projectType as any,
        ...(options.optional ? { optional: true } : {}),
        provider: {
          type: "modrinth",
          project_id: projectId,
          version_id: versionId,
        },
      };

      writeTomlFile(tomlPath, def);
      console.log(`\n${indent}✓ [Added ${projectType.toUpperCase()}] ${modName} (${slug})`);
      console.log(`${indent}   Provider: Modrinth (${projectId})`);
      console.log(`${indent}   Version:  ${versionNumber} [ID: ${versionId}] (${versionName})`);
      console.log(
        `${indent}   Side:     ${targetSide} ${options.side ? "(explicit)" : "(auto-detected)"}`,
      );
      if (options.optional) {
        console.log(`${indent}   Optional: true`);
      }
      console.log(`${indent}   File:     ${filename}`);
      console.log(`${indent}   Saved to: ${tomlPath}\n`);

      // 3. Intelligent Recursive Dependency Resolution
      const existingIds = getExistingModIdentifiers(modsDir);

      const requiredDeps = dependencies.filter(
        (d) => d.dependency_type === "required" && (d.project_id || d.version_id),
      );

      if (requiredDeps.length > 0) {
        console.log(
          `${indent}🔍 [Dependency Checker] Inspecting ${requiredDeps.length} required dependencies for ${modName}...`,
        );

        for (const dep of requiredDeps) {
          const depTarget = dep.project_id || dep.version_id;
          if (!depTarget) continue;

          // Check if already in pack
          if (existingIds.has(depTarget.toLowerCase())) {
            const depName = existingIds.get(depTarget.toLowerCase());
            console.log(
              `${indent}   ✓ [Satisfied] ${depName} (${depTarget}) is already installed.`,
            );
            continue;
          }

          console.log(
            `\n${indent}   ⚡ [Auto-Resolving Missing Dependency] Installing: ${depTarget}...`,
          );
          try {
            await addMod({
              packDir: options.packDir,
              query: depTarget,
              side: targetSide, // Inherit same side (client/server/both)
              versionId: dep.version_id || undefined,
              depth: depth + 1,
            });
            refreshExistingModIdentifiers(existingIds, modsDir, depTarget.toLowerCase());
          } catch (depErr: any) {
            console.warn(
              `${indent}   ⚠️ Could not automatically install dependency '${depTarget}': ${depErr.message}`,
            );
          }
        }
      }
    } else if (providerType === "curseforge") {
      const indent = "  ".repeat(depth);
      const verDisplay = explicitVersion ? ` (File: ${explicitVersion})` : "";
      console.log(
        `${indent}[Artifact Manager] Querying CurseForge for '${query}'${verDisplay} (Target: MC ${targetMc}, ${targetLoader})...`,
      );

      const project = await CurseForgeClient.findMod(query);
      if (project.gameId !== CURSEFORGE_MINECRAFT_GAME_ID) {
        throw new Error(`CurseForge project '${query}' is not a Minecraft project.`);
      }
      if (project.classId !== undefined && project.classId !== CURSEFORGE_MODS_CLASS_ID) {
        throw new Error(`CurseForge project '${project.name}' is not a Minecraft mod project.`);
      }
      if (project.isAvailable === false) {
        throw new Error(`CurseForge project '${project.name}' (${project.id}) is not available.`);
      }
      if (project.allowModDistribution === false) {
        throw new Error(
          `CurseForge project '${project.name}' does not permit third-party downloads. Download the .jar manually and add the local file instead.`,
        );
      }

      let selectedFile: CurseForgeFile;
      if (explicitVersion) {
        if (!/^\d+$/.test(explicitVersion)) {
          throw new Error(
            `CurseForge versions must be pinned by numeric file ID; received '${explicitVersion}'.`,
          );
        }
        selectedFile = await CurseForgeClient.getFile(project.id, Number(explicitVersion));

        const versionNames = selectedFile.gameVersions.map((version) => version.toLowerCase());
        const matchesMinecraft = selectedFile.gameVersions.includes(targetMc);
        const matchesFabric = versionNames.some(
          (version) => version === "fabric" || version.includes("fabric"),
        );
        if (!matchesMinecraft || !matchesFabric) {
          console.warn(
            `${indent}⚠ [Compatibility Override] File ${selectedFile.id} is not explicitly tagged for Minecraft ${targetMc} + Fabric.`,
          );
        }
      } else {
        const compatibleFiles = await CurseForgeClient.getModFiles(project.id, {
          gameVersion: targetMc,
          modLoaderType: CURSEFORGE_FABRIC_LOADER_TYPE,
        });
        selectedFile = compatibleFiles[0];
        if (!selectedFile) {
          throw new Error(
            `No compatible CurseForge file found for '${project.name}' on Minecraft ${targetMc} (Fabric). ` +
              `Use --version <file_id> only if you intentionally want to override compatibility filtering.`,
          );
        }
      }

      await CurseForgeClient.getDownloadUrl(project.id, selectedFile.id, selectedFile);

      const slug = project.slug.toLowerCase();
      const targetSide = options.side || "both";
      const tomlPath = path.join(modsDir, `${slug}.toml`);
      if (fs.existsSync(tomlPath)) {
        const existing = parseTomlFile<ModDefinition>(tomlPath);
        const sameProject =
          existing.provider.type === "curseforge" && existing.provider.project_id === project.id;
        if (!sameProject) {
          throw new Error(
            `Cannot add CurseForge project '${project.name}': descriptor '${slug}.toml' already belongs to another project or provider.`,
          );
        }
      }

      const def: ModDefinition = {
        name: project.name,
        side: targetSide,
        type: "mod",
        ...(options.optional ? { optional: true } : {}),
        provider: {
          type: "curseforge",
          project_id: project.id,
          file_id: selectedFile.id,
        },
      };
      writeTomlFile(tomlPath, def);

      console.log(`\n${indent}✓ [Added MOD] ${project.name} (${slug})`);
      console.log(`${indent}   Provider: CurseForge (${project.id})`);
      console.log(`${indent}   File:     ${selectedFile.displayName} [ID: ${selectedFile.id}]`);
      console.log(
        `${indent}   Side:     ${targetSide} ${options.side ? "(explicit)" : "(default)"}`,
      );
      if (options.optional) {
        console.log(`${indent}   Optional: true`);
      }
      console.log(`${indent}   JAR:      ${selectedFile.fileName}`);
      console.log(`${indent}   Saved to: ${tomlPath}\n`);

      const requiredDependencies = (selectedFile.dependencies || []).filter(
        (dependency) => dependency.relationType === 3,
      );
      if (requiredDependencies.length > 0) {
        const existingIds = getExistingModIdentifiers(modsDir);
        console.log(
          `${indent}🔍 [Dependency Checker] Inspecting ${requiredDependencies.length} required dependencies for ${project.name}...`,
        );

        for (const dependency of requiredDependencies) {
          const dependencyId = String(dependency.modId);
          if (existingIds.has(dependencyId)) {
            const depName = existingIds.get(dependencyId);
            console.log(
              `${indent}   ✓ [Satisfied] ${depName} (CurseForge ${dependencyId}) is already installed.`,
            );
            continue;
          }

          console.log(
            `\n${indent}   ⚡ [Auto-Resolving Missing Dependency] Installing: ${dependencyId}...`,
          );
          try {
            await addMod({
              packDir: options.packDir,
              query: dependencyId,
              side: targetSide,
              provider: "curseforge",
              depth: depth + 1,
            });
          } catch (error: any) {
            throw new Error(
              `Required CurseForge dependency '${dependencyId}' for '${project.name}' could not be installed: ${error.message}`,
              { cause: error },
            );
          }
          refreshExistingModIdentifiers(existingIds, modsDir, dependencyId);
        }
      }
    } else {
      throw new Error(`Provider '${providerType}' not supported for automatic resolution yet.`);
    }
  }

  // Only perform root-level lockfile and manifest builds
  if (depth === 0) {
    console.log("[Mod Manager] Updating pack.lock.json and manifests...");
    const lockFile = path.join(options.packDir, "pack.lock.json");
    const manifestDir = path.resolve(path.join(options.packDir, "..", "manifest"));

    await resolvePack({ packDir: options.packDir, lockFile });
    await buildManifests({ packDir: options.packDir, lockFile, outDir: manifestDir });

    console.log(`\n🎉 Mod and all required dependencies added and synchronized successfully!`);
  }
}

export async function removeMod(options: RemoveModOptions) {
  const modsDir = path.join(options.packDir, "mods");
  const lockFile = path.join(options.packDir, "pack.lock.json");
  const manifestDir = path.resolve(path.join(options.packDir, "..", "manifest"));

  const targetToml = path.join(modsDir, `${options.modId}.toml`);
  if (!fs.existsSync(targetToml)) {
    throw new Error(`Mod descriptor not found: ${targetToml}`);
  }

  const def = parseTomlFile<ModDefinition>(targetToml);
  fs.unlinkSync(targetToml);
  console.log(`✓ [Deleted] ${targetToml} (${def.name})`);

  // Remove from lockfile if present
  if (fs.existsSync(lockFile)) {
    const lock = readJsonFile<PackLock>(lockFile);
    if (lock.artifacts && lock.artifacts[options.modId]) {
      delete lock.artifacts[options.modId];
      writeJsonFile(lockFile, lock, true);
      console.log(`✓ [Removed from Lockfile] ${options.modId}`);
    }
  }

  // Re-build manifests
  console.log("[Mod Manager] Re-building manifests...");
  await buildManifests({ packDir: options.packDir, lockFile, outDir: manifestDir });

  console.log(`\n🎉 Mod '${options.modId}' removed and manifests synchronized successfully!`);
}

function os_ensure_dir(dir: string) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
