# Custom JARs Architecture & Reference

This document details how proprietary, in-house, and custom override JARs are managed and served in the Lampas Modpack Pipeline.

---

## 1. Provider Specification (`type = "lampas"`)

Unlike third-party mods sourced from Modrinth or CurseForge CDNs, custom JARs are hosted and distributed through the **Lampas Portal content-addressed blob route** (`/api/v1/blobs/<sha256>` -> `302` redirect to presigned Railway Bucket GET URL).

### TOML Definition (`pack/mods/<slug>.toml`)

```toml
#:schema ../../schemas/mod.schema.json
name = "Lampas Overrides"
side = "both" # "client" | "server" | "both"

[provider]
type = "lampas"
file = "custom/lampas2-overrides-1.0.0.jar"
```

### Key Properties

- `name`: Display name rendered in the Launcher and client catalog.
- `side`: Controls which distribution manifests include the mod:
  - `client`: Client-only HUD, visuals, audio, or client mods. Excluded from `server-manifest.json`.
  - `server`: Server-only performance, admin tools, logging, or world generation mods. Excluded from `client-manifest.json`.
  - `both`: Shared mechanics, custom network protocol mods (`lampas-core`), synced items/blocks. Included in both manifests.
- `provider.type`: Must be `"lampas"`.
- `provider.file`: Path relative to the `pack/` directory (conventionally `custom/<filename>.jar`).

---

## 2. Lockfile Representation (`pack/pack.lock.json`)

When `lampasctl resolve` runs, the resolver:

1. Locates the physical `.jar` under `pack/custom/`.
2. Computes the file size and streaming SHA-1, SHA-256, and SHA-512 hashes.
3. Generates the relative download path `/api/v1/blobs/<sha256>`.
4. Writes an artifact entry into `pack/pack.lock.json`:

```json
"lampas2-overrides-1_0_0": {
  "id": "lampas2-overrides-1_0_0",
  "name": "lampas2-overrides-1.0.0",
  "side": "both",
  "filename": "lampas2-overrides-1.0.0.jar",
  "size": 130456,
  "sha1": "9f86d0...",
  "sha256": "3a7c6f...",
  "sha512": "b91e2...",
  "downloadUrl": "/api/v1/blobs/3a7c6f...",
  "artifactType": "mod",
  "targetDir": "mods",
  "provider": {
    "type": "lampas",
    "file": "custom/lampas2-overrides-1.0.0.jar"
  }
}
```

---

## 3. Portal URL Precedence & Optional Local Manifests

`lampasctl` resolves the Portal base URL in this order:

- `manifest`: `--portal` -> `PORTAL_BASE_URL` -> `pack.toml [portal] base_url` (`https://dev.lampas.town`) -> `https://portal.lampas.town`
- `publish`: `--portal` -> `PACK_PORTAL_URL` -> `pack.toml [portal] base_url`

Blob URLs inside `client-manifest.json` and `server-manifest.json` stay relative (`/api/v1/blobs/<sha256>`), and `lampasctl deploy`/`start`/`install` or the launcher resolve them against their Portal URL. Only `release.json` and `serverManifest.resourcePack.url` bake in the Portal base URL.

If you are testing against a local Portal (`http://localhost:3000`) as well as `https://dev.lampas.town`, you can run:

```powershell
bun run manifest:dual
```

---

## 4. Portal Blob Publishing (`lampasctl publish`)

During `lampasctl publish`:

1. `lampasctl` discovers all `provider = "lampas"` artifacts across `client-manifest.json`, `server-manifest.json`, and `serverManifest.resourcePack`, verifying each file's size and SHA-256 locally.
2. It sends `POST /api/v1/blobs/prepare` (authenticated with `PACK_PUBLISH_SECRET`) to check which SHA-256 blobs are missing from Railway Bucket.
3. Only missing blobs are uploaded directly to Railway Bucket via short-lived presigned PUT URLs (raw binary bytes, bounded concurrency, no base64 encoding).
4. It sends `POST /api/v1/releases/publish` with the release metadata, manifests, and target channels.
