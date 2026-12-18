import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildManifests } from "../src/manifest";
import { inspectPackGitState } from "../src/pack-git";
import { publishRelease } from "../src/publisher";
import {
  compareDotVersions,
  parseMsStoreCatalog,
  verifyMinimumLauncherInStore,
} from "../src/store-check";

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function setupGitPackFixture(options: { minimumLauncherVersion?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lampas-release-gate-test-"));
  const packDir = path.join(root, "pack");
  const manifestDir = path.join(root, "manifest");
  fs.mkdirSync(path.join(packDir, "mods"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "custom"), { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });

  const jarBytes = "test-mod-bytes";
  const jarSha = crypto.createHash("sha256").update(jarBytes).digest("hex");
  fs.writeFileSync(path.join(packDir, "custom", "lampas-test.jar"), jarBytes, "utf-8");

  fs.writeFileSync(
    path.join(packDir, "pack.toml"),
    `#:schema ../schemas/pack.schema.json

[pack]
name = "Lampas Release Gate Test"
version = "2.7.24"
minecraft = "26.2"

[loader]
type = "fabric"
version = "0.20.1"

[portal]
base_url = "http://localhost:3000"

[launcher]
minimum_version = "${options.minimumLauncherVersion ?? "1.9.0"}"
protocol = 3
`,
    "utf-8",
  );

  fs.writeFileSync(
    path.join(packDir, "mods", "lampas-test.toml"),
    `#:schema ../../schemas/artifact-definition.schema.json

name = "Lampas Test"
side = "both"

[provider]
type = "lampas"
file = "custom/lampas-test.jar"
`,
    "utf-8",
  );

  fs.writeFileSync(
    path.join(packDir, "pack.lock.json"),
    JSON.stringify(
      {
        schema: 1,
        packName: "Lampas Release Gate Test",
        packVersion: "2.7.24",
        minecraft: "26.2",
        loader: { type: "fabric", version: "0.20.1" },
        updated: "2026-12-18T00:00:00.000Z",
        artifacts: {
          "lampas-test": {
            id: "lampas-test",
            name: "Lampas Test",
            side: "both",
            filename: "lampas-test.jar",
            size: Buffer.byteLength(jarBytes),
            sha256: jarSha,
            downloadUrl: `/api/v1/blobs/${jarSha}`,
            artifactType: "mod",
            targetDir: "mods",
            provider: { type: "lampas", file: "custom/lampas-test.jar" },
          },
        },
      },
      null,
      2,
    ),
    "utf-8",
  );

  git(packDir, "init");
  git(packDir, "config", "user.email", "ci@lampas.invalid");
  git(packDir, "config", "user.name", "Lampas CI");
  git(packDir, "add", ".");
  git(packDir, "commit", "-m", "initial pack");
  const commit = git(packDir, "rev-parse", "HEAD");

  return {
    root,
    packDir,
    manifestDir,
    jarSha,
    commit,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function storeCatalogPayload(versions: string[], installable = true) {
  return {
    Products: [
      {
        DisplaySkuAvailabilities: [
          {
            Sku: {
              Properties: {
                Packages: versions.map((v) => ({
                  PackageFullName: `JustBecausePH.LampasLauncher_${v}_x64__abc123`,
                })),
              },
            },
            Availabilities: [{ Actions: installable ? ["Fulfill", "Details"] : ["Details"] }],
          },
        ],
      },
    ],
  };
}

describe("pack git provenance & clean-tree publish gate (#245, #438)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("inspectPackGitState reports clean, modified, untracked, and non-git states", () => {
    const fixture = setupGitPackFixture();
    try {
      const clean = inspectPackGitState(fixture.packDir);
      expect(clean.isGitRepo).toBe(true);
      expect(clean.isDirty).toBe(false);
      expect(clean.commit).toBe(fixture.commit);

      fs.appendFileSync(path.join(fixture.packDir, "pack.toml"), "\n# dirty\n");
      const modified = inspectPackGitState(fixture.packDir);
      expect(modified.isDirty).toBe(true);
      expect(modified.dirtyEntries.some((e) => e.includes("pack.toml"))).toBe(true);

      git(fixture.packDir, "checkout", "--", "pack.toml");
      fs.writeFileSync(path.join(fixture.packDir, "untracked.txt"), "hi", "utf-8");
      const untracked = inspectPackGitState(fixture.packDir);
      expect(untracked.isDirty).toBe(true);
      expect(untracked.dirtyEntries.some((e) => e.includes("untracked.txt"))).toBe(true);

      const nonGit = inspectPackGitState(fixture.manifestDir);
      expect(nonGit.isGitRepo).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  test("buildManifests populates gitCommit on clean pack tree and omits it when dirty", async () => {
    const fixture = setupGitPackFixture();
    try {
      const cleanRes = await buildManifests({
        packDir: fixture.packDir,
        lockFile: path.join(fixture.packDir, "pack.lock.json"),
        outDir: fixture.manifestDir,
        checkFabricMeta: false,
      });
      expect(cleanRes.release.gitCommit).toBe(fixture.commit);

      fs.writeFileSync(path.join(fixture.packDir, "dirty.txt"), "uncommitted", "utf-8");
      const dirtyRes = await buildManifests({
        packDir: fixture.packDir,
        lockFile: path.join(fixture.packDir, "pack.lock.json"),
        outDir: fixture.manifestDir,
        checkFabricMeta: false,
      });
      expect(dirtyRes.release.gitCommit).toBeUndefined();
    } finally {
      fixture.cleanup();
    }
  });

  test("publishRelease rejects dirty pack tree, missing gitCommit, and mismatched gitCommit before any HTTP call", async () => {
    const fixture = setupGitPackFixture();
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response("unexpected", { status: 500 });
    }) as any;

    try {
      // 1. Build manifests while clean, then dirty pack/
      await buildManifests({
        packDir: fixture.packDir,
        lockFile: path.join(fixture.packDir, "pack.lock.json"),
        outDir: fixture.manifestDir,
        checkFabricMeta: false,
      });
      fs.writeFileSync(path.join(fixture.packDir, "mods", "uncommitted.toml"), "x", "utf-8");

      await expect(
        publishRelease({
          manifestDir: fixture.manifestDir,
          packDir: fixture.packDir,
          portalUrl: "http://localhost:3000",
          publishSecret: "secret",
          skipFabricMetaCheck: true,
          skipStoreCheck: true,
        }),
      ).rejects.toThrow("dirty pack tree");
      expect(fetchCalls).toBe(0);

      // 2. Rebuild manifests while dirty (no gitCommit), then commit -> mismatch / missing gitCommit
      await buildManifests({
        packDir: fixture.packDir,
        lockFile: path.join(fixture.packDir, "pack.lock.json"),
        outDir: fixture.manifestDir,
        checkFabricMeta: false,
      });
      fs.unlinkSync(path.join(fixture.packDir, "mods", "uncommitted.toml"));

      await expect(
        publishRelease({
          manifestDir: fixture.manifestDir,
          packDir: fixture.packDir,
          portalUrl: "http://localhost:3000",
          publishSecret: "secret",
          skipFabricMetaCheck: true,
          skipStoreCheck: true,
        }),
      ).rejects.toThrow("has no gitCommit");
      expect(fetchCalls).toBe(0);

      // 3. Stale gitCommit after a newer pack commit
      await buildManifests({
        packDir: fixture.packDir,
        lockFile: path.join(fixture.packDir, "pack.lock.json"),
        outDir: fixture.manifestDir,
        checkFabricMeta: false,
      });
      fs.writeFileSync(path.join(fixture.packDir, "note.txt"), "new commit", "utf-8");
      git(fixture.packDir, "add", "note.txt");
      git(fixture.packDir, "commit", "-m", "advance pack HEAD");

      await expect(
        publishRelease({
          manifestDir: fixture.manifestDir,
          packDir: fixture.packDir,
          portalUrl: "http://localhost:3000",
          publishSecret: "secret",
          skipFabricMetaCheck: true,
          skipStoreCheck: true,
        }),
      ).rejects.toThrow("does not match pack/ HEAD");
      expect(fetchCalls).toBe(0);
    } finally {
      fixture.cleanup();
    }
  });

  test("publishRelease sends populated gitCommit when pack tree and manifests are clean and aligned", async () => {
    const fixture = setupGitPackFixture({ minimumLauncherVersion: "1.9.0" });
    let publishedPayload: any;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("displaycatalog.mp.microsoft.com")) {
        return Response.json(storeCatalogPayload(["1.5.3.0", "1.12.0.0"], true));
      }
      if (url.endsWith("/api/v1/blobs/prepare")) {
        return Response.json({
          blobs: [{ sha256: fixture.jarSha, status: "exists", storageKey: "k" }],
        });
      }
      if (url.endsWith("/api/v1/releases/publish")) {
        publishedPayload = JSON.parse(String(init?.body));
        return Response.json({ success: true, version: "2.7.24", channelsUpdated: ["dev"] });
      }
      return new Response("Not Found", { status: 404 });
    }) as any;

    try {
      await buildManifests({
        packDir: fixture.packDir,
        lockFile: path.join(fixture.packDir, "pack.lock.json"),
        outDir: fixture.manifestDir,
        checkFabricMeta: false,
      });

      await publishRelease({
        manifestDir: fixture.manifestDir,
        packDir: fixture.packDir,
        portalUrl: "http://localhost:3000",
        publishSecret: "secret",
        channel: "dev",
        skipFabricMetaCheck: true,
      });

      expect(publishedPayload?.gitCommit).toBe(fixture.commit);
      expect(publishedPayload?.minimumLauncherVersion).toBe("1.9.0");
    } finally {
      fixture.cleanup();
    }
  });
});

describe("Microsoft Store minimumLauncherVersion gate (#262)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("compareDotVersions orders dotted numeric versions properly", () => {
    expect(compareDotVersions("1.9.0", "1.9.0.0")).toBe(0);
    expect(compareDotVersions("1.12.0.0", "1.9.0")).toBe(1);
    expect(compareDotVersions("1.8.2.0", "1.9.0")).toBe(-1);
    expect(compareDotVersions("1.5.10.0", "1.5.3.0")).toBe(1);
  });

  test("parseMsStoreCatalog finds highest version and installability across SKUs", () => {
    const parsed = parseMsStoreCatalog(storeCatalogPayload(["1.5.3.0", "1.12.0.0", "1.9.0.0"]));
    expect(parsed.highestVersion).toBe("1.12.0.0");
    expect(parsed.installable).toBe(true);
  });

  test("verifyMinimumLauncherInStore allows >= minimum and blocks behind/non-installable Store listings", async () => {
    const okFetch = (async () =>
      Response.json(storeCatalogPayload(["1.5.3.0", "1.12.0.0"], true))) as unknown as typeof fetch;
    const res = await verifyMinimumLauncherInStore("1.9.0", { fetchFn: okFetch });
    expect(res.storeVersion).toBe("1.12.0.0");

    const equalFetch = (async () =>
      Response.json(storeCatalogPayload(["1.9.0.0"], true))) as unknown as typeof fetch;
    expect(
      (await verifyMinimumLauncherInStore("1.9.0", { fetchFn: equalFetch })).storeVersion,
    ).toBe("1.9.0.0");

    const behindFetch = (async () =>
      Response.json(storeCatalogPayload(["1.8.2.0"], true))) as unknown as typeof fetch;
    await expect(verifyMinimumLauncherInStore("1.9.0", { fetchFn: behindFetch })).rejects.toThrow(
      "currently serves 1.8.2.0",
    );

    const nonInstallableFetch = (async () =>
      Response.json(storeCatalogPayload(["1.13.0.0"], false))) as unknown as typeof fetch;
    await expect(
      verifyMinimumLauncherInStore("1.13.0", { fetchFn: nonInstallableFetch }),
    ).rejects.toThrow("no installable package");
  });

  test("publishRelease blocks before blob prepare when Store is behind minimumLauncherVersion", async () => {
    const fixture = setupGitPackFixture({ minimumLauncherVersion: "1.13.0" });
    let blobPrepareCalled = false;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("displaycatalog.mp.microsoft.com")) {
        return Response.json(storeCatalogPayload(["1.12.0.0"], true));
      }
      if (url.endsWith("/api/v1/blobs/prepare")) {
        blobPrepareCalled = true;
      }
      return new Response("unexpected", { status: 500 });
    }) as any;

    try {
      await buildManifests({
        packDir: fixture.packDir,
        lockFile: path.join(fixture.packDir, "pack.lock.json"),
        outDir: fixture.manifestDir,
        checkFabricMeta: false,
      });

      await expect(
        publishRelease({
          manifestDir: fixture.manifestDir,
          packDir: fixture.packDir,
          portalUrl: "http://localhost:3000",
          publishSecret: "secret",
          skipFabricMetaCheck: true,
        }),
      ).rejects.toThrow("minimumLauncherVersion 1.13.0");
      expect(blobPrepareCalled).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });
});
