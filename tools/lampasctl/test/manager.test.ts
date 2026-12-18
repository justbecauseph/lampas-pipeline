import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as fflate from "fflate";
import { addMod } from "../src/manager";
import { resolvePack } from "../src/resolver";
import { parseTomlFile } from "../src/utils";
import type { ModDefinition } from "../src/types";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function createPackFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lampas-manager-"));
  const packDir = path.join(dir, "pack");
  fs.mkdirSync(path.join(packDir, "mods"), { recursive: true });
  fs.writeFileSync(
    path.join(packDir, "pack.toml"),
    [
      "[pack]",
      'name = "Manager Test Pack"',
      'version = "1.0.0"',
      'minecraft = "26.2"',
      "",
      "[loader]",
      'type = "fabric"',
      'version = "0.19.3"',
      "",
    ].join("\n"),
  );
  return { dir, packDir };
}

const mockProjectData = {
  id: "4I1XuqiY",
  slug: "entity-model-features",
  title: "[EMF] Entity Model Features",
  project_type: "mod",
  client_side: "required",
  server_side: "unsupported",
};

const mockVersions = [
  {
    id: "jFT7K26t",
    project_id: "4I1XuqiY",
    name: "3.2.6-neoforge-26.2",
    version_number: "3.2.6-neoforge-26.2",
    game_versions: ["26.2"],
    loaders: ["neoforge"],
    files: [{ filename: "entity_model_features-3.2.6-26.2-neoforge.jar", primary: true }],
    dependencies: [],
  },
  {
    id: "xQeW3qQB",
    project_id: "4I1XuqiY",
    name: "3.2.6-fabric-26.2",
    version_number: "3.2.6-fabric-26.2",
    game_versions: ["26.2"],
    loaders: ["fabric", "quilt"],
    files: [{ filename: "entity_model_features-3.2.6-26.2-fabric.jar", primary: true }],
    dependencies: [],
  },
  {
    id: "e3rC4B72",
    project_id: "4I1XuqiY",
    name: "3.3.1-fabric-1.21",
    version_number: "3.3.1-fabric-1.21",
    game_versions: ["1.21", "1.21.1"],
    loaders: ["fabric", "quilt"],
    files: [{ filename: "entity_model_features-3.3.1-1.21-fabric.jar", primary: true }],
    dependencies: [],
  },
];

function setupModrinthFetchMock() {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);

    if (
      url.pathname === "/v2/project/entity-model-features" ||
      url.pathname === "/v2/project/4I1XuqiY"
    ) {
      return Response.json(mockProjectData);
    }
    if (
      url.pathname === "/v2/project/4I1XuqiY/version" ||
      url.pathname === "/v2/project/entity-model-features/version"
    ) {
      return Response.json(mockVersions);
    }
    if (url.pathname === "/v2/version/xQeW3qQB") {
      return Response.json(mockVersions[1]);
    }
    if (url.pathname === "/v2/version/jFT7K26t") {
      return Response.json(mockVersions[0]);
    }
    if (url.pathname === "/v2/version/3.2.6-fabric-26.2") {
      return new Response("Bad Request", { status: 400 });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
}

describe("Modrinth direct version resolution", () => {
  test("resolves direct version URL (https://modrinth.com/mod/.../version/...) to specific version_id", async () => {
    const { packDir } = createPackFixture();
    setupModrinthFetchMock();

    await addMod({
      packDir,
      query: "https://modrinth.com/mod/entity-model-features/version/3.2.6-fabric-26.2",
      depth: 1, // Skip root resolvePack/buildManifests
    });

    const tomlPath = path.join(packDir, "mods", "entity-model-features.toml");
    expect(fs.existsSync(tomlPath)).toBe(true);

    const def = parseTomlFile<ModDefinition>(tomlPath);
    expect(def.provider.type).toBe("modrinth");
    if (def.provider.type === "modrinth") {
      expect(def.provider.project_id).toBe("4I1XuqiY");
      expect(def.provider.version_id).toBe("xQeW3qQB");
    }
  });

  test("resolves direct version URL with project prefix (https://modrinth.com/project/.../version/...)", async () => {
    const { packDir } = createPackFixture();
    setupModrinthFetchMock();

    await addMod({
      packDir,
      query: "https://modrinth.com/project/entity-model-features/version/3.2.6-fabric-26.2",
      depth: 1,
    });

    const tomlPath = path.join(packDir, "mods", "entity-model-features.toml");
    const def = parseTomlFile<ModDefinition>(tomlPath);
    expect(def.provider.type).toBe("modrinth");
    if (def.provider.type === "modrinth") {
      expect(def.provider.version_id).toBe("xQeW3qQB");
    }
  });

  test("resolves direct version URL (https://modrinth.com/version/{version_id})", async () => {
    const { packDir } = createPackFixture();
    setupModrinthFetchMock();

    await addMod({
      packDir,
      query: "https://modrinth.com/version/xQeW3qQB",
      depth: 1,
    });

    const tomlPath = path.join(packDir, "mods", "entity-model-features.toml");
    const def = parseTomlFile<ModDefinition>(tomlPath);
    expect(def.provider.type).toBe("modrinth");
    if (def.provider.type === "modrinth") {
      expect(def.provider.project_id).toBe("4I1XuqiY");
      expect(def.provider.version_id).toBe("xQeW3qQB");
    }
  });

  test("resolves inline version syntax entity-model-features@3.2.6-fabric-26.2 to specific version_id", async () => {
    const { packDir } = createPackFixture();
    setupModrinthFetchMock();

    await addMod({
      packDir,
      query: "entity-model-features@3.2.6-fabric-26.2",
      depth: 1,
    });

    const tomlPath = path.join(packDir, "mods", "entity-model-features.toml");
    const def = parseTomlFile<ModDefinition>(tomlPath);
    expect(def.provider.type).toBe("modrinth");
    if (def.provider.type === "modrinth") {
      expect(def.provider.version_id).toBe("xQeW3qQB");
    }
  });

  test("selects compatible loader build (Fabric) over NeoForge when version prefix is passed", async () => {
    const { packDir } = createPackFixture();
    setupModrinthFetchMock();

    await addMod({
      packDir,
      query: "entity-model-features",
      versionId: "3.2.6",
      depth: 1,
    });

    const tomlPath = path.join(packDir, "mods", "entity-model-features.toml");
    const def = parseTomlFile<ModDefinition>(tomlPath);
    expect(def.provider.type).toBe("modrinth");
    if (def.provider.type === "modrinth") {
      expect(def.provider.version_id).toBe("xQeW3qQB");
    }
  });

  test("resolves when raw version ID is passed as query", async () => {
    const { packDir } = createPackFixture();
    setupModrinthFetchMock();

    await addMod({
      packDir,
      query: "xQeW3qQB",
      depth: 1,
    });

    const tomlPath = path.join(packDir, "mods", "entity-model-features.toml");
    const def = parseTomlFile<ModDefinition>(tomlPath);
    expect(def.provider.type).toBe("modrinth");
    if (def.provider.type === "modrinth") {
      expect(def.provider.project_id).toBe("4I1XuqiY");
      expect(def.provider.version_id).toBe("xQeW3qQB");
    }
  });
});

describe("direct URL add", () => {
  const exampleUrl = "https://files.example.com/dl/example-mod-1.0.0.jar";
  const exampleJar = Buffer.from(
    fflate.zipSync({
      "fabric.mod.json": new TextEncoder().encode(
        JSON.stringify({
          schemaVersion: 1,
          id: "example_mod",
          version: "1.0.0",
          name: "Example Mod",
        }),
      ),
    }),
  );
  // Computed with node:crypto from the fixture bytes, not from the implementation.
  const expectedSha256 = createHash("sha256").update(exampleJar).digest("hex");

  const fixtureDirs: string[] = [];
  afterEach(() => {
    for (const dir of fixtureDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function createDirectPackFixture() {
    const fixture = createPackFixture();
    fixtureDirs.push(fixture.dir);
    return fixture;
  }

  function serveJar(requests: string[], servedUrl = exampleUrl, body = exampleJar) {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
      requests.push(url);
      return url === servedUrl
        ? new Response(body, { status: 200 })
        : new Response("Not Found", { status: 404 });
    }) as typeof fetch;
  }

  function blobPath(dir: string, sha256: string): string {
    return path.join(dir, ".lampas", "cache", "sha256", sha256.slice(0, 2), sha256);
  }

  // depth: 1 skips the root resolve and manifest build, as the Modrinth tests do.
  test("writes a direct descriptor with the pinned sha256, file name and size", async () => {
    const { dir, packDir } = createDirectPackFixture();
    const requests: string[] = [];
    serveJar(requests);

    await addMod({ packDir, query: exampleUrl, side: "client", depth: 1 });

    const def = parseTomlFile<ModDefinition>(path.join(packDir, "mods", "example_mod.toml"));
    expect(def.name).toBe("Example Mod");
    expect(def.side).toBe("client");
    expect(def.provider).toEqual({
      type: "direct",
      url: exampleUrl,
      sha256: expectedSha256,
      filename: "example-mod-1.0.0.jar",
      size: exampleJar.length,
    });

    // resolve takes the bytes from the blob cache that add wrote, so the URL is fetched once.
    await resolvePack({ packDir, lockFile: path.join(packDir, "pack.lock.json") });
    expect(requests.filter((url) => url === exampleUrl)).toHaveLength(1);
    expect(fs.existsSync(blobPath(dir, expectedSha256))).toBe(true);
  });

  test("uses --id for the descriptor file name", async () => {
    const { packDir } = createDirectPackFixture();
    serveJar([]);

    await addMod({ packDir, query: exampleUrl, id: "custom-id", depth: 1 });

    const def = parseTomlFile<ModDefinition>(path.join(packDir, "mods", "custom-id.toml"));
    expect(def.name).toBe("Example Mod");
    expect(fs.existsSync(path.join(packDir, "mods", "example_mod.toml"))).toBe(false);
  });

  test("accepts --sha256 that matches the download in either case", async () => {
    const { packDir } = createDirectPackFixture();
    serveJar([]);

    await addMod({
      packDir,
      query: exampleUrl,
      sha256: expectedSha256.toUpperCase(),
      depth: 1,
    });

    const def = parseTomlFile<ModDefinition>(path.join(packDir, "mods", "example_mod.toml"));
    expect(def.provider).toMatchObject({ type: "direct", sha256: expectedSha256 });
  });

  test("rejects a download that does not match --sha256 and writes nothing", async () => {
    const { dir, packDir } = createDirectPackFixture();
    serveJar([]);
    const wrongSha256 = createHash("sha256").update("not the jar").digest("hex");

    await expect(
      addMod({ packDir, query: exampleUrl, sha256: wrongSha256, depth: 1 }),
    ).rejects.toThrow("does not match --sha256");
    expect(fs.existsSync(path.join(packDir, "mods", "example_mod.toml"))).toBe(false);
    expect(fs.existsSync(blobPath(dir, expectedSha256))).toBe(false);
  });

  test("rejects a direct URL whose path does not end in .jar without requesting it", async () => {
    const { packDir } = createDirectPackFixture();
    const requests: string[] = [];
    serveJar(requests);

    await expect(
      addMod({
        packDir,
        query: "https://files.example.com/dl/example-mod-1.0.0.zip",
        depth: 1,
      }),
    ).rejects.toThrow("must be https and point at a .jar file");
    expect(requests).toHaveLength(0);
    expect(fs.readdirSync(path.join(packDir, "mods"))).toEqual([]);
  });

  test("rejects an http:// direct URL without requesting it", async () => {
    const { packDir } = createDirectPackFixture();
    const requests: string[] = [];
    serveJar(requests);

    await expect(
      addMod({ packDir, query: exampleUrl.replace("https://", "http://"), depth: 1 }),
    ).rejects.toThrow("must be https and point at a .jar file");
    expect(requests).toHaveLength(0);
    expect(fs.readdirSync(path.join(packDir, "mods"))).toEqual([]);
  });

  test("replaces a descriptor with the same id and keeps its name, side and notes", async () => {
    const { packDir } = createDirectPackFixture();
    fs.writeFileSync(
      path.join(packDir, "mods", "some-id.toml"),
      [
        'name = "Original Name"',
        'side = "client"',
        'notes = "Pinned by hand"',
        "[provider]",
        'type = "modrinth"',
        'project_id = "4I1XuqiY"',
        'version_id = "xQeW3qQB"',
        "",
      ].join("\n"),
    );
    serveJar([]);

    await addMod({ packDir, query: exampleUrl, id: "some-id", depth: 1 });

    const def = parseTomlFile<ModDefinition>(path.join(packDir, "mods", "some-id.toml"));
    expect(def.provider.type).toBe("direct");
    expect(def.name).toBe("Original Name");
    expect(def.side).toBe("client");
    expect(def.notes).toBe("Pinned by hand");
  });

  test("updates an exact-id direct descriptor in place without --id", async () => {
    const { packDir } = createDirectPackFixture();
    fs.writeFileSync(
      path.join(packDir, "mods", "example_mod.toml"),
      [
        'name = "Hand Name"',
        'side = "server"',
        'notes = "Kept"',
        "[provider]",
        'type = "direct"',
        'url = "https://files.example.com/dl/old-1.0.0.jar"',
        `sha256 = "${"0".repeat(64)}"`,
        "",
      ].join("\n"),
    );
    serveJar([]);

    await addMod({ packDir, query: exampleUrl, depth: 1 });

    const def = parseTomlFile<ModDefinition>(path.join(packDir, "mods", "example_mod.toml"));
    expect(def.name).toBe("Hand Name");
    expect(def.side).toBe("server");
    expect(def.notes).toBe("Kept");
    expect(def.provider).toMatchObject({ type: "direct", url: exampleUrl, sha256: expectedSha256 });
  });

  test("rejects a 200 response that is not a readable jar and writes nothing", async () => {
    const { dir, packDir } = createDirectPackFixture();
    const brokenUrl = "https://files.example.com/dl/broken-mod-1.0.0.jar";
    const brokenBytes = Buffer.from("<html>not a jar</html>");
    serveJar([], brokenUrl, brokenBytes);

    await expect(addMod({ packDir, query: brokenUrl, depth: 1 })).rejects.toThrow(
      `Downloaded file from ${brokenUrl} is not a readable jar (`,
    );
    expect(fs.readdirSync(path.join(packDir, "mods"))).toEqual([]);
    const brokenSha256 = createHash("sha256").update(brokenBytes).digest("hex");
    expect(fs.existsSync(blobPath(dir, brokenSha256))).toBe(false);
  });

  test("requires --id for a jar without fabric.mod.json, and adds it with --id", async () => {
    const { packDir } = createDirectPackFixture();
    const plainUrl = "https://files.example.com/dl/plain-lib-1.0.jar";
    const plainJar = Buffer.from(
      fflate.zipSync({
        "META-INF/MANIFEST.MF": new TextEncoder().encode("Manifest-Version: 1.0\n"),
      }),
    );
    serveJar([], plainUrl, plainJar);

    await expect(addMod({ packDir, query: plainUrl, depth: 1 })).rejects.toThrow(
      "'plain-lib-1.0.jar' has no fabric.mod.json; pass --id <id> to name its descriptor.",
    );
    expect(fs.readdirSync(path.join(packDir, "mods"))).toEqual([]);

    await addMod({ packDir, query: plainUrl, id: "plain-lib", depth: 1 });

    const def = parseTomlFile<ModDefinition>(path.join(packDir, "mods", "plain-lib.toml"));
    expect(def.provider).toEqual({
      type: "direct",
      url: plainUrl,
      sha256: createHash("sha256").update(plainJar).digest("hex"),
      filename: "plain-lib-1.0.jar",
      size: plainJar.length,
    });
  });

  test("refuses a fabric id whose -/_ variant has a Modrinth descriptor and leaves it unchanged", async () => {
    const { packDir } = createDirectPackFixture();
    const existingPath = path.join(packDir, "mods", "example-mod.toml");
    const existingText = [
      'name = "Example Mod"',
      'side = "both"',
      "[provider]",
      'type = "modrinth"',
      'project_id = "4I1XuqiY"',
      'version_id = "xQeW3qQB"',
      "",
    ].join("\n");
    fs.writeFileSync(existingPath, existingText);
    serveJar([]);

    await expect(addMod({ packDir, query: exampleUrl, depth: 1 })).rejects.toThrow(
      "pack/mods/example-mod.toml already exists (modrinth provider). Pass --id example-mod to replace it, or another --id to add a separate descriptor.",
    );
    expect(fs.readFileSync(existingPath, "utf-8")).toBe(existingText);
    expect(fs.existsSync(path.join(packDir, "mods", "example_mod.toml"))).toBe(false);
  });

  test("rejects a download name with ':' before requesting the URL", async () => {
    const { packDir } = createDirectPackFixture();
    const requests: string[] = [];
    serveJar(requests);

    await expect(
      addMod({ packDir, query: "https://files.example.com/dl/a%3Ab.jar", depth: 1 }),
    ).rejects.toThrow("Direct URL file name 'a:b.jar' is not a valid pack file name.");
    expect(requests).toHaveLength(0);
  });

  test("sends a beta.curseforge.com project URL to the CurseForge path, not the direct branch", async () => {
    const { packDir } = createDirectPackFixture();
    serveJar([]);

    const error = await addMod({
      packDir,
      query: "https://beta.curseforge.com/minecraft/mc-mods/appleskin",
      depth: 1,
    }).then(
      () => undefined,
      (err: Error) => err,
    );
    expect(error?.message ?? "").not.toContain("point at a .jar file");
    expect(fs.readdirSync(path.join(packDir, "mods"))).toEqual([]);
  });

  test("sends a staging.modrinth.com project URL to the Modrinth path, not the direct branch", async () => {
    const { packDir } = createDirectPackFixture();
    setupModrinthFetchMock();

    await addMod({
      packDir,
      query: "https://staging.modrinth.com/mod/entity-model-features",
      depth: 1,
    });

    const def = parseTomlFile<ModDefinition>(
      path.join(packDir, "mods", "entity-model-features.toml"),
    );
    expect(def.provider.type).toBe("modrinth");
  });

  test("takes the direct branch for a cdn.modrinth.com .jar URL", async () => {
    const { packDir } = createDirectPackFixture();
    const cdnUrl = "https://cdn.modrinth.com/data/abc123/versions/1.0.0/example-mod-1.0.0.jar";
    serveJar([], cdnUrl);

    await addMod({ packDir, query: cdnUrl, depth: 1 });

    const def = parseTomlFile<ModDefinition>(path.join(packDir, "mods", "example_mod.toml"));
    expect(def.provider).toMatchObject({
      type: "direct",
      url: cdnUrl,
      filename: "example-mod-1.0.0.jar",
    });
  });

  test("rejects --id and --sha256 with a Modrinth slug or URL before any request", async () => {
    const { packDir } = createDirectPackFixture();
    const requests: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
      requests.push(
        typeof input === "string" || input instanceof URL ? input.toString() : input.url,
      );
      throw new Error("unexpected fetch");
    }) as typeof fetch;
    const applyOnly = "--id and --sha256 apply only to a direct .jar URL.";

    await expect(
      addMod({ packDir, query: "entity-model-features", id: "emf", depth: 1 }),
    ).rejects.toThrow(applyOnly);
    await expect(
      addMod({
        packDir,
        query: "https://modrinth.com/mod/entity-model-features",
        sha256: expectedSha256,
        depth: 1,
      }),
    ).rejects.toThrow(applyOnly);
    expect(requests).toHaveLength(0);
    expect(fs.readdirSync(path.join(packDir, "mods"))).toEqual([]);
  });

  test("rejects an --id that is not lowercase before any request", async () => {
    const { packDir } = createDirectPackFixture();
    const requests: string[] = [];
    serveJar(requests);

    await expect(addMod({ packDir, query: exampleUrl, id: "Bad Id", depth: 1 })).rejects.toThrow(
      "--id must be lowercase letters, digits, '-' or '_'.",
    );
    expect(requests).toHaveLength(0);
  });
});

describe("add --optional validation", () => {
  test("writes optional = true for Modrinth, direct URL, and local jar mods when side is client", async () => {
    const { dir, packDir } = createPackFixture();
    try {
      // 1. Modrinth client mod
      setupModrinthFetchMock();
      await addMod({
        packDir,
        query: "entity-model-features",
        side: "client",
        optional: true,
        depth: 1,
      });
      const mrDef = parseTomlFile<ModDefinition>(
        path.join(packDir, "mods", "entity-model-features.toml"),
      );
      expect(mrDef.side).toBe("client");
      expect(mrDef.optional).toBe(true);

      // 2. Local .jar client mod
      const localJarPath = path.join(dir, "local-opt-mod.jar");
      fs.writeFileSync(localJarPath, "fake-jar-bytes");
      await addMod({
        packDir,
        query: localJarPath,
        side: "client",
        optional: true,
        depth: 1,
      });
      const localDef = parseTomlFile<ModDefinition>(
        path.join(packDir, "mods", "local-opt-mod.toml"),
      );
      expect(localDef.side).toBe("client");
      expect(localDef.optional).toBe(true);

      // 3. Direct URL client mod
      const directJar = Buffer.from(
        fflate.zipSync({
          "fabric.mod.json": new TextEncoder().encode(
            JSON.stringify({
              schemaVersion: 1,
              id: "direct_opt",
              version: "1.0.0",
              name: "Direct Opt",
            }),
          ),
        }),
      );
      const directUrl = "https://files.example.com/dl/direct-opt-1.0.0.jar";
      globalThis.fetch = (async () =>
        new Response(directJar, { status: 200 })) as unknown as typeof fetch;
      await addMod({
        packDir,
        query: directUrl,
        side: "client",
        optional: true,
        depth: 1,
      });
      const directDef = parseTomlFile<ModDefinition>(path.join(packDir, "mods", "direct_opt.toml"));
      expect(directDef.side).toBe("client");
      expect(directDef.optional).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects --optional without --side client before any network request", async () => {
    const { dir, packDir } = createPackFixture();
    const requests: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
      requests.push(
        typeof input === "string" || input instanceof URL ? input.toString() : input.url,
      );
      throw new Error("unexpected fetch");
    }) as typeof fetch;

    try {
      for (const side of [undefined, "both", "server"] as const) {
        await expect(
          addMod({
            packDir,
            query: "entity-model-features",
            side,
            optional: true,
            depth: 1,
          }),
        ).rejects.toThrow("--optional is only allowed with --side client.");
      }
      expect(requests).toHaveLength(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects --optional for Modrinth shaderpack and resourcepack projects", async () => {
    const { dir, packDir } = createPackFixture();
    try {
      for (const projectType of ["shader", "resourcepack"] as const) {
        globalThis.fetch = (async () =>
          Response.json({
            id: "proj1",
            slug: `test-${projectType}`,
            title: `Test ${projectType}`,
            project_type: projectType,
            client_side: "required",
            server_side: "unsupported",
          })) as unknown as typeof fetch;

        await expect(
          addMod({
            packDir,
            query: `test-${projectType}`,
            side: "client",
            optional: true,
            depth: 1,
          }),
        ).rejects.toThrow(`--optional is only allowed for mod artifacts (got '${projectType}'`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
