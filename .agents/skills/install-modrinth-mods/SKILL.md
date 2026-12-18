---
name: install-modrinth-mods
description: >-
  Add, update, hold, blacklist, or remove Modrinth, CurseForge, and direct-URL mods, shaders, and
  resource packs in the Lampas modpack pipeline via `lampasctl`. Use when installing or updating
  upstream mods, pinning versions, configuring distribution sides (`client`, `server`, `both`),
  resolving `pack.lock.json`, validating dependencies, or checking upstream updates.
---

# Install Modrinth (and Upstream) Mods

Use `bun run lampasctl` directly from the `lampas-pipeline` root to add, update, or remove Modrinth, CurseForge, and direct-URL artifacts. For full pack management (including `pack.toml`, config patches, and custom JARs) see `manage-lampas-pack`; for releasing, see `lampas-pipeline-release`.

> [!NOTE]
> `pack/` is a git submodule of the private `justbecauseph/lampas2-pack` repository, and `manifest/` is gitignored. Ensure `pack/` is on `main` before editing (`git -C pack switch main`). Commit and push inside `pack/` first, then commit the `pack` pointer in `lampas-pipeline`.

- Run `bun run lampasctl help` or `bun run lampasctl <command> --help` (`-h` / `help <command>`) for CLI usage.
- Pass `--verbose` (for example `bun run lampasctl --verbose resolve`) for per-artifact progress.
- Do not hand-write `pack/mods/*.toml` or edit `pack/pack.lock.json` directly.

## 1. Add Mods, Shaders, and Resource Packs (`lampasctl add`)

### Modrinth (default provider)

```powershell
# Latest compatible release for pack.toml's Minecraft & Fabric versions
bun run lampasctl add sodium --side client

# Pinned version (inline @ / : / ==, -v / --version, or version URL)
bun run lampasctl add appleskin@2.5.1 --side client
bun run lampasctl add iris -v 1.7.0 --side client
bun run lampasctl add https://modrinth.com/mod/lithium --side both
bun run lampasctl add https://modrinth.com/version/v9e8X1z --side client
```

- **Side auto-detection:** If `--side` is omitted, `lampasctl` queries Modrinth `client_side`/`server_side` metadata.
- **Shaders & resource packs:** Saved under `pack/shaderpacks/` or `pack/resourcepacks/` with `side = "client"`.
- **Transitive dependencies:** Required Modrinth dependencies are installed recursively with the same target side.

### CurseForge

```powershell
bun run lampasctl add https://www.curseforge.com/minecraft/mc-mods/appleskin --side client
bun run lampasctl add appleskin --provider curseforge --side client
bun run lampasctl add 248787 --provider curseforge --version 5604145 --side client
```

- Requires `CURSEFORGE_API_KEY` in the environment or `.env`.
- `--version` accepts a numeric CurseForge file ID.
- CurseForge `add` defaults `--side` to `both` when omitted; pass `--side` explicitly for client-only or server-only mods.

### Direct HTTPS `.jar` URL

```powershell
bun run lampasctl add https://example.com/files/some-mod-1.0.jar --id some-mod --side both
bun run lampasctl add https://cdn.modrinth.com/data/.../mod.jar --sha256 <64-hex> --side client
```

- Auto-detected for non-Modrinth/CurseForge `https://.../*.jar` URLs (including `cdn.modrinth.com`), or forced with `--provider direct`.
- Pins `sha256`, `size`, and `filename`; `--version` is rejected and no dependencies are installed.
- Client-side direct URLs only download in the Lampas launcher if their host is on the launcher's allowlist (`cdn.modrinth.com`, `edge.forgecdn.net`, `mediafilez.forgecdn.net`, and the Portal blob route).

## 2. Validate, Manifest, and Diff

Always run `validate` after `add` or `remove`:

```powershell
bun run lampasctl validate
```

- `validate` checks `fabric.mod.json` and nested jar-in-jar (`jars`) `depends`/`breaks` per side, Fabric Meta compatibility (`--skip-meta-check` offline), `[[hold]]`/`[[blacklist]]`, descriptor-to-lock source-pin drift and stale lock entries across `mods/`, `resourcepacks/`, `shaderpacks/`, and `shaders/`, staged `lampas` resource-pack/shader-pack hashes and sizes, and manifest schema/protected-path rules.
- `bun run lampasctl manifest` regenerates `manifest/` (stamping `gitCommit` when `pack/` is clean) and prints a Portal comparison against `stable` (or `--channel dev|beta|stable`, skipped with `--no-portal-diff`) using `PACK_DEPLOY_TOKEN` from `.env`/shell.
- `bun run lampasctl diff --from <old-manifest.json> --to manifest/client-manifest.json` compares two manifests.

## 3. Check & Apply Upstream Updates, Holds, and Blacklists

```powershell
bun run lampasctl check-updates
bun run lampasctl check-updates --markdown update_summary.md
bun run lampasctl check-updates --apply
bun run lampasctl check-updates --force --apply
```

- Checks `mods/`, `shaderpacks/`, `shaders/`, and `resourcepacks/` (skips `direct` and `lampas` artifacts) and automatically skips releases whose `mc` tag targets another Minecraft release line.
- After `--apply`, run `bun run lampasctl resolve`, `bun run lampasctl manifest`, and `bun run lampasctl validate`.
- **`[[hold]]` in `pack/pack.toml`:** Keeps an installed descriptor pinned (`--force` does **not** release holds; `mod_id` must match the exact case-sensitive descriptor basename).
- **`[[blacklist]]` in `pack/pack.toml`:** Blocks `mod_id`, `project_id`, or `version_id` rules (`validate` rejects installed blacklisted artifacts; `--force` bypasses blacklists for `check-updates` only).

## 4. Remove a Mod (`lampasctl remove`)

```powershell
bun run lampasctl remove <mod-id>   # alias: rm
```

Remove any matching `[[hold]]` in `pack/pack.toml` (and any `[launcher.resourcepacks]`/`[server.resourcepack]` reference), then run `bun run lampasctl validate`.

## References & Scripts

- [Modrinth & Upstream Integration Reference](./references/modrinth-guide.md)
- [Install Helper Script](./scripts/install-modrinth.ts)
