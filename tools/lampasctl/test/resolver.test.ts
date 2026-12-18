import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolvePack } from "../src/resolver";

describe("bulk Modrinth resolution", () => {
  test("resolves 125 pinned versions in two requests", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lampas-resolver-"));
    const packDir = path.join(dir, "pack");
    const modsDir = path.join(packDir, "mods");
    fs.mkdirSync(modsDir, { recursive: true });
    fs.writeFileSync(
      path.join(packDir, "pack.toml"),
      [
        "[pack]",
        'name = "Batch Test"',
        'version = "1.0.0"',
        'minecraft = "26.2"',
        "[loader]",
        'type = "fabric"',
        'version = "0.19.3"',
        "",
      ].join("\n"),
    );
    for (let i = 0; i < 125; i++) {
      fs.writeFileSync(
        path.join(modsDir, `mod-${i}.toml`),
        [
          `name = "Mod ${i}"`,
          'side = "both"',
          "[provider]",
          'type = "modrinth"',
          `project_id = "p${i}"`,
          `version_id = "v${i}"`,
          "",
        ].join("\n"),
      );
    }

    const originalFetch = globalThis.fetch;
    const versionBatchSizes: number[] = [];
    let projectBatchCount = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === "string" || input instanceof URL ? input.toString() : input.url,
      );
      const ids = JSON.parse(url.searchParams.get("ids") || "[]") as string[];
      if (url.pathname.endsWith("/versions")) {
        versionBatchSizes.push(ids.length);
        return Response.json(
          ids.map((id) => {
            const index = Number(id.slice(1));
            return {
              id,
              project_id: `p${index}`,
              name: `Version ${index}`,
              version_number: "1.0.0",
              game_versions: ["26.2"],
              loaders: ["fabric"],
              files: [
                {
                  hashes: { sha1: "1".repeat(40), sha256: "2".repeat(64), sha512: "3".repeat(128) },
                  url: `https://cdn.example/mod-${index}.jar`,
                  filename: `mod-${index}.jar`,
                  primary: true,
                  size: 1024,
                },
              ],
            };
          }),
        );
      }
      if (url.pathname.endsWith("/projects")) {
        projectBatchCount++;
        return Response.json(
          ids.map((id) => ({
            id,
            slug: id,
            title: id,
            description: "fixture",
            categories: [],
          })),
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const lock = await resolvePack({ packDir, lockFile: path.join(packDir, "pack.lock.json") });
      expect(Object.keys(lock.artifacts)).toHaveLength(125);
      expect(versionBatchSizes).toEqual([80, 45]);
      expect(projectBatchCount).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloads and calculates sha256 when Modrinth API only supplies sha512", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lampas-resolver-stream-"));
    const packDir = path.join(dir, "pack");
    const modsDir = path.join(packDir, "mods");
    fs.mkdirSync(modsDir, { recursive: true });
    fs.writeFileSync(
      path.join(packDir, "pack.toml"),
      [
        "[pack]",
        'name = "Stream Test"',
        'version = "1.0.0"',
        'minecraft = "26.2"',
        "[loader]",
        'type = "fabric"',
        'version = "0.19.3"',
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(modsDir, "better-end.toml"),
      [
        'name = "BetterEnd"',
        'side = "both"',
        "[provider]",
        'type = "modrinth"',
        'project_id = "gc8OEnCC"',
        'version_id = "tBdZGZeX"',
        "",
      ].join("\n"),
    );

    const sampleData = Buffer.from("simulated jar content for better-end mod");
    const crypto = await import("node:crypto");
    const sampleSha1 = crypto.createHash("sha1").update(sampleData).digest("hex");
    const sampleSha256 = crypto.createHash("sha256").update(sampleData).digest("hex");
    const sampleSha512 = crypto.createHash("sha512").update(sampleData).digest("hex");

    let downloadCount = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
      if (url.includes("/versions?ids=")) {
        return Response.json([
          {
            id: "tBdZGZeX",
            project_id: "gc8OEnCC",
            name: "better-end-26.101.2",
            version_number: "26.101.2",
            game_versions: ["26.2"],
            loaders: ["fabric"],
            files: [
              {
                hashes: { sha1: sampleSha1, sha512: sampleSha512 }, // Note: sha256 omitted as Modrinth does
                url: "https://cdn.example/better-end-26.101.2.jar",
                filename: "better-end-26.101.2.jar",
                primary: true,
                size: sampleData.length,
              },
            ],
          },
        ]);
      }
      if (url.includes("/projects?ids=")) {
        return Response.json([
          {
            id: "gc8OEnCC",
            slug: "betterend",
            title: "BetterEnd",
            description: "End overhaul",
            categories: ["worldgen"],
          },
        ]);
      }
      if (url === "https://cdn.example/better-end-26.101.2.jar") {
        downloadCount++;
        return new Response(sampleData, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const lockFile = path.join(packDir, "pack.lock.json");
      const lock = await resolvePack({ packDir, lockFile });
      expect(lock.artifacts["better-end"]).toBeDefined();
      expect(lock.artifacts["better-end"].sha256).toBe(sampleSha256);
      expect(lock.artifacts["better-end"].sha512).toBe(sampleSha512);
      expect(downloadCount).toBe(1);

      // Verify cached on disk
      const cachePath = path.resolve(
        dir,
        ".lampas",
        "cache",
        "modrinth",
        "gc8OEnCC",
        "tBdZGZeX",
        "better-end-26.101.2.jar",
      );
      expect(fs.existsSync(cachePath)).toBe(true);

      // Resolving again should reuse existingLock / disk cache without re-downloading
      const secondLock = await resolvePack({ packDir, lockFile });
      expect(secondLock.artifacts["better-end"].sha256).toBe(sampleSha256);
      expect(downloadCount).toBe(1); // No new network downloads
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("direct provider resolution", () => {
  const jarBytes = Buffer.from("direct provider fixture jar bytes\n");
  const jarUrl = "https://files.example.com/dl/example-mod-1.0.0.jar";
  // Expected values are computed here with node:crypto, not taken from the resolver.
  const expectedSha256 = createHash("sha256").update(jarBytes).digest("hex");
  const expectedSha1 = createHash("sha1").update(jarBytes).digest("hex");
  const expectedSha512 = createHash("sha512").update(jarBytes).digest("hex");

  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function createDirectPack(providerLines: string[]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lampas-direct-resolver-"));
    const packDir = path.join(dir, "pack");
    fs.mkdirSync(path.join(packDir, "mods"), { recursive: true });
    fs.writeFileSync(
      path.join(packDir, "pack.toml"),
      [
        "[pack]",
        'name = "Direct Test"',
        'version = "1.0.0"',
        'minecraft = "26.2"',
        "[loader]",
        'type = "fabric"',
        'version = "0.19.3"',
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(packDir, "mods", "example-mod.toml"),
      ['name = "Example Mod"', 'side = "both"', "[provider]", ...providerLines, ""].join("\n"),
    );
    return { dir, packDir, lockFile: path.join(packDir, "pack.lock.json") };
  }

  /** Serves `body` for `url` and returns the list of every requested URL. */
  function serveFile(url: string, body: Buffer): string[] {
    const requested: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const requestUrl =
        typeof input === "string" || input instanceof URL ? input.toString() : input.url;
      requested.push(requestUrl);
      return requestUrl === url
        ? new Response(new Uint8Array(body), { status: 200 })
        : new Response("not found", { status: 404 });
    }) as typeof fetch;
    return requested;
  }

  function blobPath(dir: string, sha256: string): string {
    return path.join(dir, ".lampas", "cache", "sha256", sha256.slice(0, 2), sha256);
  }

  test("resolves a url and sha256 descriptor to the real hashes, size and file name", async () => {
    const { dir, packDir, lockFile } = createDirectPack([
      'type = "direct"',
      `url = "${jarUrl}"`,
      `sha256 = "${expectedSha256}"`,
    ]);
    const requested = serveFile(jarUrl, jarBytes);
    try {
      const lock = await resolvePack({ packDir, lockFile });

      expect(lock.artifacts["example-mod"]).toEqual({
        id: "example-mod",
        name: "Example Mod",
        side: "both",
        filename: "example-mod-1.0.0.jar",
        size: jarBytes.length,
        sha256: expectedSha256,
        sha512: expectedSha512,
        sha1: expectedSha1,
        downloadUrl: jarUrl,
        artifactType: "mod",
        targetDir: "mods",
        provider: { type: "direct" },
      });
      expect(requested.filter((url) => url === jarUrl)).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reuses the lock entry on the next resolve without downloading", async () => {
    const { dir, packDir, lockFile } = createDirectPack([
      'type = "direct"',
      `url = "${jarUrl}"`,
      `sha256 = "${expectedSha256}"`,
    ]);
    const requested = serveFile(jarUrl, jarBytes);
    try {
      const first = await resolvePack({ packDir, lockFile });

      // Remove the blob cache so that only the lock entry can supply the hashes.
      fs.rmSync(blobPath(dir, expectedSha256), { force: true });
      const second = await resolvePack({ packDir, lockFile });

      expect(second.artifacts["example-mod"]).toEqual(first.artifacts["example-mod"]);
      expect(requested.filter((url) => url === jarUrl)).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects a download whose bytes do not match the descriptor sha256", async () => {
    const wrongSha256 = createHash("sha256").update("different bytes").digest("hex");
    const { dir, packDir, lockFile } = createDirectPack([
      'type = "direct"',
      `url = "${jarUrl}"`,
      `sha256 = "${wrongSha256}"`,
    ]);
    serveFile(jarUrl, jarBytes);
    try {
      await expect(resolvePack({ packDir, lockFile })).rejects.toThrow();
      expect(fs.existsSync(blobPath(dir, wrongSha256))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects a declared size that differs from the downloaded bytes", async () => {
    const { dir, packDir, lockFile } = createDirectPack([
      'type = "direct"',
      `url = "${jarUrl}"`,
      `sha256 = "${expectedSha256}"`,
      `size = ${jarBytes.length + 1}`,
    ]);
    serveFile(jarUrl, jarBytes);
    try {
      await expect(resolvePack({ packDir, lockFile })).rejects.toThrow(
        `direct provider size ${jarBytes.length + 1} does not match the downloaded file (${jarBytes.length} bytes)`,
      );
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects an http url before making any request", async () => {
    const httpUrl = jarUrl.replace("https://", "http://");
    const { dir, packDir, lockFile } = createDirectPack([
      'type = "direct"',
      `url = "${httpUrl}"`,
      `sha256 = "${expectedSha256}"`,
    ]);
    const requested = serveFile(httpUrl, jarBytes);
    try {
      await expect(resolvePack({ packDir, lockFile })).rejects.toThrow(
        "direct provider url must be an absolute https URL.",
      );
      expect(requested).toHaveLength(0);
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects a declared sha1 that does not match the downloaded bytes", async () => {
    const wrongSha1 = createHash("sha1").update("different bytes").digest("hex");
    const { dir, packDir, lockFile } = createDirectPack([
      'type = "direct"',
      `url = "${jarUrl}"`,
      `sha256 = "${expectedSha256}"`,
      `sha1 = "${wrongSha1}"`,
    ]);
    serveFile(jarUrl, jarBytes);
    try {
      await expect(resolvePack({ packDir, lockFile })).rejects.toThrow(
        `direct provider sha1 ${wrongSha1} does not match the downloaded file (${expectedSha1}).`,
      );
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("uses the descriptor filename instead of the URL's file name", async () => {
    const { dir, packDir, lockFile } = createDirectPack([
      'type = "direct"',
      `url = "${jarUrl}"`,
      `sha256 = "${expectedSha256}"`,
      'filename = "renamed-mod.jar"',
    ]);
    serveFile(jarUrl, jarBytes);
    try {
      const lock = await resolvePack({ packDir, lockFile });
      expect(lock.artifacts["example-mod"].filename).toBe("renamed-mod.jar");
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloads again when the descriptor url changes after the lock was written", async () => {
    const mirrorUrl = "https://mirror.example.com/dl/example-mod-1.0.0.jar";
    const { dir, packDir, lockFile } = createDirectPack([
      'type = "direct"',
      `url = "${jarUrl}"`,
      `sha256 = "${expectedSha256}"`,
    ]);
    serveFile(jarUrl, jarBytes);
    try {
      await resolvePack({ packDir, lockFile });

      // Remove the blob cache so that only the lock entry could supply the bytes.
      fs.rmSync(blobPath(dir, expectedSha256), { force: true });
      fs.writeFileSync(
        path.join(packDir, "mods", "example-mod.toml"),
        [
          'name = "Example Mod"',
          'side = "both"',
          "[provider]",
          'type = "direct"',
          `url = "${mirrorUrl}"`,
          `sha256 = "${expectedSha256}"`,
          "",
        ].join("\n"),
      );
      const requested = serveFile(mirrorUrl, jarBytes);

      const lock = await resolvePack({ packDir, lockFile });

      expect(lock.artifacts["example-mod"].downloadUrl).toBe(mirrorUrl);
      expect(requested.filter((url) => url === mirrorUrl)).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects a descriptor filename that is not a valid pack file name", async () => {
    const { dir, packDir, lockFile } = createDirectPack([
      'type = "direct"',
      `url = "${jarUrl}"`,
      `sha256 = "${expectedSha256}"`,
      'filename = "a:b.jar"',
    ]);
    const requested = serveFile(jarUrl, jarBytes);
    try {
      await expect(resolvePack({ packDir, lockFile })).rejects.toThrow(
        "direct provider filename 'a:b.jar' is not a valid file name.",
      );
      expect(requested).toHaveLength(0);
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects a non-string sha1 before any request", async () => {
    const { dir, packDir, lockFile } = createDirectPack([
      'type = "direct"',
      `url = "${jarUrl}"`,
      `sha256 = "${expectedSha256}"`,
      "sha1 = 1234",
    ]);
    const requested = serveFile(jarUrl, jarBytes);
    try {
      await expect(resolvePack({ packDir, lockFile })).rejects.toThrow(
        "direct provider sha1 must be a 40-character hex digest.",
      );
      expect(requested).toHaveLength(0);
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects a size of 0 before any request", async () => {
    const { dir, packDir, lockFile } = createDirectPack([
      'type = "direct"',
      `url = "${jarUrl}"`,
      `sha256 = "${expectedSha256}"`,
      "size = 0",
    ]);
    const requested = serveFile(jarUrl, jarBytes);
    try {
      await expect(resolvePack({ packDir, lockFile })).rejects.toThrow(
        "direct provider size must be a positive integer.",
      );
      expect(requested).toHaveLength(0);
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("optional descriptor resolution", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("persists optional: true in pack.lock.json for client mods and omits it when false or unset", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lampas-opt-resolver-"));
    const packDir = path.join(dir, "pack");
    const modsDir = path.join(packDir, "mods");
    fs.mkdirSync(modsDir, { recursive: true });
    fs.writeFileSync(
      path.join(packDir, "pack.toml"),
      `[pack]\nname = "Opt Resolve"\nversion = "1.0.0"\nminecraft = "26.2"\n[loader]\ntype = "fabric"\nversion = "0.19.3"\n`,
    );
    fs.writeFileSync(
      path.join(modsDir, "opt-client.toml"),
      `name = "Opt Client"\nside = "client"\noptional = true\n[provider]\ntype = "modrinth"\nproject_id = "p1"\nversion_id = "v1"\n`,
    );
    fs.writeFileSync(
      path.join(modsDir, "req-client.toml"),
      `name = "Req Client"\nside = "client"\noptional = false\n[provider]\ntype = "modrinth"\nproject_id = "p2"\nversion_id = "v2"\n`,
    );

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === "string" || input instanceof URL ? input.toString() : input.url,
      );
      if (url.pathname.endsWith("/versions")) {
        return Response.json([
          {
            id: "v1",
            project_id: "p1",
            name: "1.0",
            version_number: "1.0",
            game_versions: ["26.2"],
            loaders: ["fabric"],
            files: [
              {
                hashes: { sha1: "1".repeat(40), sha256: "2".repeat(64), sha512: "3".repeat(128) },
                url: "https://cdn.example/opt-client.jar",
                filename: "opt-client.jar",
                primary: true,
                size: 512,
              },
            ],
          },
          {
            id: "v2",
            project_id: "p2",
            name: "1.0",
            version_number: "1.0",
            game_versions: ["26.2"],
            loaders: ["fabric"],
            files: [
              {
                hashes: { sha1: "4".repeat(40), sha256: "5".repeat(64), sha512: "6".repeat(128) },
                url: "https://cdn.example/req-client.jar",
                filename: "req-client.jar",
                primary: true,
                size: 512,
              },
            ],
          },
        ]);
      }
      if (url.pathname.endsWith("/projects")) {
        return Response.json([]);
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const lock = await resolvePack({ packDir, lockFile: path.join(packDir, "pack.lock.json") });
      expect(lock.artifacts["opt-client"].optional).toBe(true);
      expect(lock.artifacts["req-client"].optional).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects optional = true on both/server mods and shaderpacks before any network request", async () => {
    const cases = [
      {
        dirName: "mods",
        fileName: "bad-both.toml",
        content: `name = "Bad Both"\nside = "both"\noptional = true\n[provider]\ntype = "modrinth"\nproject_id = "p1"\nversion_id = "v1"\n`,
        expected: "'optional = true' is only valid when side is 'client'",
      },
      {
        dirName: "mods",
        fileName: "bad-server.toml",
        content: `name = "Bad Server"\nside = "server"\noptional = true\n[provider]\ntype = "modrinth"\nproject_id = "p2"\nversion_id = "v2"\n`,
        expected: "'optional = true' is only valid when side is 'client'",
      },
      {
        dirName: "shaderpacks",
        fileName: "bad-shader.toml",
        content: `name = "Bad Shader"\nside = "client"\ntype = "shader"\noptional = true\n[provider]\ntype = "modrinth"\nproject_id = "p3"\nversion_id = "v3"\n`,
        expected: "'optional' is only allowed on mod descriptors",
      },
    ];

    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error("unexpected fetch");
    }) as unknown as typeof fetch;

    for (const c of cases) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lampas-opt-resolver-bad-"));
      const packDir = path.join(dir, "pack");
      fs.mkdirSync(path.join(packDir, c.dirName), { recursive: true });
      fs.writeFileSync(
        path.join(packDir, "pack.toml"),
        `[pack]\nname = "Bad"\nversion = "1.0.0"\nminecraft = "26.2"\n[loader]\ntype = "fabric"\nversion = "0.19.3"\n`,
      );
      fs.writeFileSync(path.join(packDir, c.dirName, c.fileName), c.content);
      try {
        await expect(
          resolvePack({ packDir, lockFile: path.join(packDir, "pack.lock.json") }),
        ).rejects.toThrow(c.expected);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    expect(fetchCalls).toBe(0);
  });
});
