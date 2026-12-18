import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { validatePack } from "../src/validator";

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function sha1Hex(content: string | Buffer): string {
  return createHash("sha1").update(content).digest("hex");
}

interface FixtureOpts {
  descriptors?: Array<{
    dir: "mods" | "resourcepacks" | "shaderpacks";
    name: string;
    content: string;
  }>;
  lockArtifacts?: Record<string, unknown>;
  stagedFiles?: Array<{ relPath: string; content: string }>;
}

function setupDriftFixture(opts: FixtureOpts) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lampas-pin-drift-test-"));
  const packDir = path.join(root, "pack");
  fs.mkdirSync(path.join(packDir, "mods"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "resourcepacks"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "shaderpacks"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "custom"), { recursive: true });

  fs.writeFileSync(
    path.join(packDir, "pack.toml"),
    `[pack]\nname = "Pin Drift Test"\nversion = "1.0.0"\nminecraft = "26.2"\n\n[loader]\ntype = "fabric"\nversion = "0.20.1"\n`,
    "utf-8",
  );

  for (const d of opts.descriptors ?? []) {
    fs.writeFileSync(path.join(packDir, d.dir, `${d.name}.toml`), d.content, "utf-8");
  }

  for (const s of opts.stagedFiles ?? []) {
    const full = path.join(packDir, s.relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, s.content, "utf-8");
  }

  const lockFile = path.join(packDir, "pack.lock.json");
  fs.writeFileSync(
    lockFile,
    JSON.stringify(
      {
        schema: 1,
        packName: "Pin Drift Test",
        packVersion: "1.0.0",
        minecraft: "26.2",
        loader: { type: "fabric", version: "0.20.1" },
        updated: "2026-12-18T00:00:00.000Z",
        artifacts: opts.lockArtifacts ?? {},
      },
      null,
      2,
    ),
    "utf-8",
  );

  return {
    packDir,
    lockFile,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

async function runValidate(
  fixture: ReturnType<typeof setupDriftFixture>,
  extra: { checkStagedFiles?: boolean; checkOrphanLockEntries?: boolean } = {},
) {
  const errors: string[] = [];
  const origErr = console.error;
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
  try {
    const passed = await validatePack({
      packDir: fixture.packDir,
      lockFile: fixture.lockFile,
      checkFabricMeta: false,
      checkModMetadata: false,
      checkStagedFiles: extra.checkStagedFiles ?? true,
      checkOrphanLockEntries: extra.checkOrphanLockEntries ?? true,
    });
    return { passed, errors: errors.join("\n") };
  } finally {
    console.error = origErr;
  }
}

describe("validatePack descriptor-to-lock pin drift & staged file checks (#245)", () => {
  test("passes when Modrinth, CurseForge, direct, and staged Lampas resourcepack match pack.lock.json", async () => {
    const rpBytes = "resource-pack-zip-bytes";
    const fixture = setupDriftFixture({
      descriptors: [
        {
          dir: "mods",
          name: "sodium",
          content: `name = "Sodium"\nside = "client"\n\n[provider]\ntype = "modrinth"\nproject_id = "AANobbMI"\nversion_id = "ver-1"\n`,
        },
        {
          dir: "mods",
          name: "jei",
          content: `name = "JEI"\nside = "both"\n\n[provider]\ntype = "curseforge"\nproject_id = 238222\nfile_id = 999\n`,
        },
        {
          dir: "mods",
          name: "directmod",
          content: `name = "DirectMod"\nside = "server"\n\n[provider]\ntype = "direct"\nurl = "https://example.invalid/direct.jar"\nsha256 = "${"a".repeat(64)}"\n`,
        },
        {
          dir: "resourcepacks",
          name: "lampas2",
          content: `name = "Lampas 2"\nside = "client"\ntype = "resourcepack"\n\n[provider]\ntype = "lampas"\nfile = "custom/lampas2.zip"\n`,
        },
      ],
      stagedFiles: [{ relPath: "custom/lampas2.zip", content: rpBytes }],
      lockArtifacts: {
        sodium: {
          id: "sodium",
          name: "Sodium",
          side: "client",
          filename: "sodium.jar",
          size: 100,
          sha256: "b".repeat(64),
          downloadUrl: "https://cdn.modrinth.com/sodium.jar",
          provider: { type: "modrinth", projectId: "AANobbMI", versionId: "ver-1" },
        },
        jei: {
          id: "jei",
          name: "JEI",
          side: "both",
          filename: "jei.jar",
          size: 200,
          sha256: "c".repeat(64),
          downloadUrl: "https://edge.forgecdn.net/jei.jar",
          provider: { type: "curseforge", projectId: 238222, fileId: 999 },
        },
        directmod: {
          id: "directmod",
          name: "DirectMod",
          side: "server",
          filename: "direct.jar",
          size: 300,
          sha256: "a".repeat(64),
          downloadUrl: "https://example.invalid/direct.jar",
          provider: { type: "direct" },
        },
        lampas2: {
          id: "lampas2",
          name: "Lampas 2",
          side: "client",
          filename: "lampas2.zip",
          size: Buffer.byteLength(rpBytes),
          sha256: sha256Hex(rpBytes),
          sha1: sha1Hex(rpBytes),
          downloadUrl: `/api/v1/blobs/${sha256Hex(rpBytes)}`,
          artifactType: "resourcepack",
          targetDir: "resourcepacks",
          provider: { type: "lampas", file: "custom/lampas2.zip" },
        },
      },
    });

    try {
      const res = await runValidate(fixture);
      expect(res.errors).toBe("");
      expect(res.passed).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  test("detects Modrinth version_id drift, CurseForge file_id drift, side drift, and provider type drift", async () => {
    const fixture = setupDriftFixture({
      descriptors: [
        {
          dir: "mods",
          name: "mr-mod",
          content: `name = "MR"\nside = "client"\n\n[provider]\ntype = "modrinth"\nproject_id = "proj-1"\nversion_id = "ver-NEW"\n`,
        },
        {
          dir: "mods",
          name: "cf-mod",
          content: `name = "CF"\nside = "server"\n\n[provider]\ntype = "curseforge"\nproject_id = 10\nfile_id = 202\n`,
        },
        {
          dir: "mods",
          name: "switched",
          content: `name = "Switched"\nside = "both"\n\n[provider]\ntype = "direct"\nurl = "https://example.invalid/a.jar"\nsha256 = "${"d".repeat(64)}"\n`,
        },
      ],
      lockArtifacts: {
        "mr-mod": {
          id: "mr-mod",
          name: "MR",
          side: "both",
          filename: "mr.jar",
          size: 10,
          sha256: "e".repeat(64),
          downloadUrl: "https://cdn.modrinth.com/mr.jar",
          provider: { type: "modrinth", projectId: "proj-1", versionId: "ver-OLD" },
        },
        "cf-mod": {
          id: "cf-mod",
          name: "CF",
          side: "server",
          filename: "cf.jar",
          size: 10,
          sha256: "f".repeat(64),
          downloadUrl: "https://edge.forgecdn.net/cf.jar",
          provider: { type: "curseforge", projectId: 10, fileId: 101 },
        },
        switched: {
          id: "switched",
          name: "Switched",
          side: "both",
          filename: "switched.jar",
          size: 10,
          sha256: "d".repeat(64),
          downloadUrl: "https://cdn.modrinth.com/s.jar",
          provider: { type: "modrinth", projectId: "p", versionId: "v" },
        },
      },
    });

    try {
      const res = await runValidate(fixture);
      expect(res.passed).toBe(false);
      expect(res.errors).toContain("[Pin Drift] pack/mods/mr-mod.toml: descriptor side 'client'");
      expect(res.errors).toContain(
        "Modrinth version_id 'ver-NEW' differs from pack.lock.json 'ver-OLD'",
      );
      expect(res.errors).toContain("CurseForge file_id '202' differs from pack.lock.json '101'");
      expect(res.errors).toContain("provider type 'direct' differs from pack.lock.json 'modrinth'");
    } finally {
      fixture.cleanup();
    }
  });

  test("detects orphan lock entries and missing or hash-mismatched staged resourcepacks/shaderpacks", async () => {
    const rpBytes = "original-rp";
    const fixture = setupDriftFixture({
      descriptors: [
        {
          dir: "resourcepacks",
          name: "lampas2",
          content: `name = "Lampas 2"\nside = "client"\ntype = "resourcepack"\n\n[provider]\ntype = "lampas"\nfile = "custom/lampas2.zip"\n`,
        },
        {
          dir: "shaderpacks",
          name: "aria-shader",
          content: `name = "Aria"\nside = "client"\ntype = "shader"\n\n[provider]\ntype = "lampas"\nfile = "custom/aria-shader.zip"\n`,
        },
      ],
      stagedFiles: [
        { relPath: "custom/lampas2.zip", content: "modified-rp-bytes!" },
        // custom/aria-shader.zip intentionally missing on disk
      ],
      lockArtifacts: {
        lampas2: {
          id: "lampas2",
          name: "Lampas 2",
          side: "client",
          filename: "lampas2.zip",
          size: Buffer.byteLength(rpBytes),
          sha256: sha256Hex(rpBytes),
          downloadUrl: `/api/v1/blobs/${sha256Hex(rpBytes)}`,
          artifactType: "resourcepack",
          targetDir: "resourcepacks",
          provider: { type: "lampas", file: "custom/lampas2.zip" },
        },
        "aria-shader": {
          id: "aria-shader",
          name: "Aria",
          side: "client",
          filename: "aria-shader.zip",
          size: 12,
          sha256: "1".repeat(64),
          downloadUrl: `/api/v1/blobs/${"1".repeat(64)}`,
          artifactType: "shader",
          targetDir: "shaderpacks",
          provider: { type: "lampas", file: "custom/aria-shader.zip" },
        },
        "removed-mod": {
          id: "removed-mod",
          name: "Removed",
          side: "both",
          filename: "removed.jar",
          size: 10,
          sha256: "2".repeat(64),
          downloadUrl: "https://cdn.modrinth.com/removed.jar",
          provider: { type: "modrinth", projectId: "x", versionId: "y" },
        },
      },
    });

    try {
      const res = await runValidate(fixture);
      expect(res.passed).toBe(false);
      expect(res.errors).toContain("[Staged File Mismatch] pack/custom/lampas2.zip");
      expect(res.errors).toContain("[Missing Staged File] pack/custom/aria-shader.zip");
      expect(res.errors).toContain("[Stale Lock Entry] pack.lock.json artifact 'removed-mod'");
    } finally {
      fixture.cleanup();
    }
  });

  test("validates optional on descriptors and detects descriptor-to-lock optional drift", async () => {
    const validFixture = setupDriftFixture({
      descriptors: [
        {
          dir: "mods",
          name: "appleskin",
          content: `name = "AppleSkin"\nside = "client"\noptional = true\n\n[provider]\ntype = "modrinth"\nproject_id = "EsAfCjCV"\nversion_id = "ver-1"\n`,
        },
      ],
      lockArtifacts: {
        appleskin: {
          id: "appleskin",
          name: "AppleSkin",
          side: "client",
          optional: true,
          filename: "appleskin.jar",
          size: 100,
          sha256: "a".repeat(64),
          downloadUrl: "https://cdn.modrinth.com/appleskin.jar",
          artifactType: "mod",
          targetDir: "mods",
          provider: { type: "modrinth", projectId: "EsAfCjCV", versionId: "ver-1" },
        },
      },
    });
    try {
      const res = await runValidate(validFixture);
      expect(res.errors).toBe("");
      expect(res.passed).toBe(true);
    } finally {
      validFixture.cleanup();
    }

    const driftFixture = setupDriftFixture({
      descriptors: [
        {
          dir: "mods",
          name: "appleskin",
          content: `name = "AppleSkin"\nside = "client"\noptional = true\n\n[provider]\ntype = "modrinth"\nproject_id = "EsAfCjCV"\nversion_id = "ver-1"\n`,
        },
      ],
      lockArtifacts: {
        appleskin: {
          id: "appleskin",
          name: "AppleSkin",
          side: "client",
          filename: "appleskin.jar",
          size: 100,
          sha256: "a".repeat(64),
          downloadUrl: "https://cdn.modrinth.com/appleskin.jar",
          artifactType: "mod",
          targetDir: "mods",
          provider: { type: "modrinth", projectId: "EsAfCjCV", versionId: "ver-1" },
        },
      },
    });
    try {
      const res = await runValidate(driftFixture);
      expect(res.passed).toBe(false);
      expect(res.errors).toContain(
        "[Pin Drift] pack/mods/appleskin.toml: descriptor optional 'true' differs from pack.lock.json 'false'",
      );
    } finally {
      driftFixture.cleanup();
    }

    const invalidFixture = setupDriftFixture({
      descriptors: [
        {
          dir: "mods",
          name: "both-opt",
          content: `name = "BothOpt"\nside = "both"\noptional = true\n\n[provider]\ntype = "modrinth"\nproject_id = "p1"\nversion_id = "v1"\n`,
        },
        {
          dir: "mods",
          name: "server-opt",
          content: `name = "ServerOpt"\nside = "server"\noptional = true\n\n[provider]\ntype = "modrinth"\nproject_id = "p2"\nversion_id = "v2"\n`,
        },
        {
          dir: "shaderpacks",
          name: "shader-opt",
          content: `name = "ShaderOpt"\nside = "client"\ntype = "shader"\noptional = true\n\n[provider]\ntype = "modrinth"\nproject_id = "p3"\nversion_id = "v3"\n`,
        },
        {
          dir: "resourcepacks",
          name: "rp-opt",
          content: `name = "RPOpt"\nside = "client"\ntype = "resourcepack"\noptional = false\n\n[provider]\ntype = "modrinth"\nproject_id = "p4"\nversion_id = "v4"\n`,
        },
      ],
      lockArtifacts: {
        "both-opt": {
          id: "both-opt",
          name: "BothOpt",
          side: "both",
          filename: "both-opt.jar",
          size: 10,
          sha256: "1".repeat(64),
          downloadUrl: "https://cdn.modrinth.com/both-opt.jar",
          provider: { type: "modrinth", projectId: "p1", versionId: "v1" },
        },
        "server-opt": {
          id: "server-opt",
          name: "ServerOpt",
          side: "server",
          filename: "server-opt.jar",
          size: 10,
          sha256: "2".repeat(64),
          downloadUrl: "https://cdn.modrinth.com/server-opt.jar",
          provider: { type: "modrinth", projectId: "p2", versionId: "v2" },
        },
        "shader-opt": {
          id: "shader-opt",
          name: "ShaderOpt",
          side: "client",
          filename: "shader-opt.zip",
          size: 10,
          sha256: "3".repeat(64),
          downloadUrl: "https://cdn.modrinth.com/shader-opt.zip",
          artifactType: "shader",
          targetDir: "shaderpacks",
          provider: { type: "modrinth", projectId: "p3", versionId: "v3" },
        },
        "rp-opt": {
          id: "rp-opt",
          name: "RPOpt",
          side: "client",
          filename: "rp-opt.zip",
          size: 10,
          sha256: "4".repeat(64),
          downloadUrl: "https://cdn.modrinth.com/rp-opt.zip",
          artifactType: "resourcepack",
          targetDir: "resourcepacks",
          provider: { type: "modrinth", projectId: "p4", versionId: "v4" },
        },
      },
    });
    try {
      const res = await runValidate(invalidFixture);
      expect(res.passed).toBe(false);
      expect(res.errors).toContain(
        "[Invalid Optional] pack/mods/both-opt.toml: 'optional = true' is only valid when side is 'client' (got side 'both')",
      );
      expect(res.errors).toContain(
        "[Invalid Optional] pack/mods/server-opt.toml: 'optional = true' is only valid when side is 'client' (got side 'server')",
      );
      expect(res.errors).toContain(
        "[Invalid Optional] pack/shaderpacks/shader-opt.toml: 'optional' is only allowed on mod descriptors",
      );
      expect(res.errors).toContain(
        "[Invalid Optional] pack/resourcepacks/rp-opt.toml: 'optional' is only allowed on mod descriptors",
      );
    } finally {
      invalidFixture.cleanup();
    }
  });
});
