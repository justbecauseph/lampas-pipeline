---
name: manage-lampas-pack
description: >-
  Manage the Lampas 2 Minecraft modpack via `lampasctl` in `lampas-pipeline`: add, update, hold,
  blacklist, or remove mods, shaders, resource packs, custom JARs, and direct HTTPS JARs; edit
  `pack/pack.toml` and `pack/config-patches/client.json`; resolve `pack/pack.lock.json`, validate
  Fabric metadata and pack rules, generate manifests with Portal diffs, diff releases, and sync
  local test instances.
---

# Manage Lampas Pack (`lampasctl`)

Use this skill for day-to-day maintenance of the Lampas 2 modpack from `lampas-pipeline`. For full Portal releases and git commits/pushes, hand off to `lampas-pipeline-release`. For inspecting and updating an existing in-house custom JAR while preserving its descriptor ID, see `deploy-custom-jars` or `lampas-custom-jar-deploy`.

## 1. Preflight & Rules

Run all commands from the `lampas-pipeline` root (`bun run lampasctl <command>`).

- **Submodule state:** `pack/` is a git submodule of the private `justbecauseph/lampas2-pack` repository, and `manifest/` is gitignored. Check both repositories before editing, and ensure `pack/` is on `main` (`git submodule update` leaves a detached `HEAD`):

  ```powershell
  git status --short --branch
  git -C pack status --short --branch
  git -C pack switch main
  ```

- **CLI help:** Run `bun run lampasctl help` (or `bun run lampasctl <command> --help` / `-h` / `help <command>`) to inspect commands and flags.
- **Verbosity:** Pass `--verbose` (for example `bun run lampasctl --verbose resolve`) to print per-artifact resolution, cache hits, and downloads.
- **No hand-edits to generated/managed files:** Do not hand-write `pack/mods/*.toml` or edit `pack/pack.lock.json` directly when `lampasctl` manages them.
- **Secrets:** Never print or commit `.env` secrets (`PACK_DEPLOY_TOKEN`, `PACK_PUBLISH_SECRET`, `CURSEFORGE_API_KEY`).

## 2. Add Artifacts (`lampasctl add`)

`bun run lampasctl add <query>` writes the TOML descriptor, resolves `pack/pack.lock.json`, and rebuilds `manifest/`. Always run `bun run lampasctl validate` afterward.

### Modrinth (default provider)

```powershell
bun run lampasctl add sodium --side client
bun run lampasctl add appleskin@2.5.1 --side client
bun run lampasctl add https://modrinth.com/mod/lithium --side both
bun run lampasctl add https://modrinth.com/version/v9e8X1z --side client
```

- Supports slugs, project IDs, project URLs, version URLs, inline `@`/`:`/`==`, or `-v`/`--version`.
- If `--side` is omitted, `lampasctl` queries Modrinth project metadata (`client_side`/`server_side`) to choose `client`, `server`, or `both`.
- Shaders go to `pack/shaderpacks/` and resource packs go to `pack/resourcepacks/`, both forced to `side = "client"`.
- Required upstream dependencies are installed recursively with the same target side.

### CurseForge

```powershell
bun run lampasctl add appleskin --provider curseforge --side client
bun run lampasctl add https://www.curseforge.com/minecraft/mc-mods/appleskin --side client
bun run lampasctl add 248787 --provider curseforge --version 5604145 --side client
```

- Requires `CURSEFORGE_API_KEY` in the shell environment or `.env`.
- `--version` takes a numeric CurseForge file ID.
- CurseForge `add` defaults `--side` to `both` when omitted; pass `--side client` or `--side server` explicitly when appropriate.
- Required CurseForge dependencies (`relationType === 3`) are installed recursively. Projects that disable third-party distribution must be downloaded manually and added as a local custom JAR.

### Direct HTTPS `.jar` URL

```powershell
bun run lampasctl add https://example.com/files/some-mod-1.0.jar --side both
bun run lampasctl add https://example.com/files/some-mod-1.0.jar --id some-mod --sha256 <64-hex> --side client
```

- Auto-detected for any non-Modrinth/CurseForge `https://.../*.jar` URL (including `cdn.modrinth.com`), or forced with `--provider direct`.
- Downloads the JAR once, reads `fabric.mod.json` for the default `--id` and display name, pins `sha256`/`size`/`filename`, and caches bytes under `.lampas/cache/sha256/`.
- `--version` is rejected, and no dependencies are resolved automatically.
- **Launcher allowlist:** The Lampas desktop launcher downloads client artifacts only from allowlisted hosts (`cdn.modrinth.com`, `edge.forgecdn.net`, `mediafilez.forgecdn.net`, and the Portal's blob storage). A client-side direct URL on any other host fails to download in the launcher until that host is added to the launcher allowlist.

### Local Custom `.jar`

```powershell
bun run lampasctl add ./path/to/my-custom-mod.jar --side both
```

- Copies the JAR into `pack/custom/` and creates `pack/mods/<sanitized-filename>.toml` with `provider.type = "lampas"`.
- **Updating an existing custom JAR:** If the filename changes (for example a version bump), do **not** run `lampasctl add`, because it would create a second descriptor ID. Instead, update the existing `pack/mods/<id>.toml` (`name` and `provider.file`), replace the file in `pack/custom/`, delete the old JAR once unreferenced, and run `resolve`, `manifest`, and `validate` (see `deploy-custom-jars`).

## 3. Remove Artifacts (`lampasctl remove`)

```powershell
bun run lampasctl remove <mod-id>   # alias: rm
```

- Deletes `pack/mods/<mod-id>.toml`, removes the entry from `pack/pack.lock.json`, and rebuilds `manifest/`.
- Follow-up cleanup:
  1. Remove any matching `[[hold]]` entry in `pack/pack.toml` (`validate` and `check-updates` fail on unmatched holds).
  2. Remove any reference in `[launcher.resourcepacks].required` or `[server.resourcepack].artifact` in `pack/pack.toml`.
  3. For a `lampas` custom artifact, delete the old JAR in `pack/custom/` once no descriptor or lock entry references it.
  4. Run `bun run lampasctl validate`.

## 4. Check & Apply Updates, Holds, and Blacklists

```powershell
bun run lampasctl check-updates
bun run lampasctl check-updates --markdown update_summary.md
bun run lampasctl check-updates --apply
bun run lampasctl check-updates --force --apply
```

- Scans `mods/`, `shaderpacks/`, `shaders/`, and `resourcepacks/` for Modrinth and CurseForge descriptors; skips `direct` and `lampas` artifacts.
- Automatically passes over upstream releases whose version number or filename carries an `mc` tag for a different Minecraft release line (for example `mc26.1.2` on a `26.2` pack).
- After `--apply`, run:

  ```powershell
  bun run lampasctl resolve
  bun run lampasctl manifest
  bun run lampasctl validate
  ```

- **`[[hold]]` in `pack/pack.toml`:** Keeps an installed descriptor pinned at its current version. `check-updates` skips held descriptors and `--force` does **not** release them. `mod_id` must match the exact, case-sensitive descriptor basename (without `.toml`). Remove the `[[hold]]` when updating or removing the mod.
- **`[[blacklist]]` in `pack/pack.toml`:** Blocks matching `mod_id`, `project_id`, or `version_id` rules. `validate` fails if any installed descriptor or lock entry matches a blacklist rule, so use `[[hold]]` (not `[[blacklist]]`) to pin an installed mod. `check-updates --force` ignores blacklist rules for that invocation only.

## 5. Pack Configuration (`pack/pack.toml`, Static Dirs, Config Patches)

- **Static directories:** `pack/common/` ships to both client and server; `pack/client/` ships to client only; `pack/server/` ships to server only.
- **`[portal] base_url`:** Sets the Portal base URL (`https://dev.lampas.town`). Overridden by `--portal` or `PORTAL_BASE_URL` (`manifest`), or `--portal` / `PACK_PORTAL_URL` (`publish`).
- **`[launcher].minimum_version`:** Set to at least `"1.6.0"` for `options.txt`/`servers.dat` seeds and `options.txt` keybind patches, and at least `"1.9.0"` when using `configPatches[].modId` or pairing `[client].preserve` with config patches.
- **Resource packs (no dual delivery):** Every pack in `[launcher.resourcepacks].required` is launcher-managed in `<gameDir>/resourcepacks/` (order matters: base packs before extensions). `[server.resourcepack]` (`artifact`, `required`, `prompt`) is server-enforced via `server.properties` and excluded from `files[]`. Never list the same artifact in both.
- **`[client].preserve` & seed files:** `pack/client/options.txt` and `pack/client/servers.dat` are automatic `PRESERVE` seed files (never from `pack/common/`). Additional non-protected client/common seed paths go in `[client].preserve` and are placed only when missing.
- **`pack/config-patches/client.json`:** Supports `json`, `jsonc`, `yaml`, `toml`, `properties`, `ini`, and `text` adapters in `enforce` or `once` mode, plus optional `modId` gating. Cannot target `MANAGED`/`OPTIONAL`/`GENERATED` files or protected paths (`servers.dat`, `usercache.json`, `saves/`, etc.), except `mode: "once"`, `missingFile: "defer"`, `adapter: "properties"` `key_*` rebinds on `options.txt`.
- **`[server] motd` & `pack/server/server-icon.png`:** `motd` (max 512 chars, max 2 lines) and `server-icon.png` (64x64 PNG) are synced to the server.
- **`[server.properties]`:** Manages 14 allowlisted `server.properties` keys (`allow-flight`, `bug-report-link`, `chat-spam-threshold-seconds`, `command-spam-threshold-seconds`, `difficulty`, `enable-code-of-conduct`, `force-gamemode`, `gamemode`, `hardcore`, `hide-online-players`, `max-tick-time`, `pause-when-empty-seconds`, `player-idle-timeout`, `spawn-protection`) reconciled on `deploy`/`install`.

## 6. Resolve, Validate, Manifest, Diff, and Local Sync

```powershell
# Resolve pinned descriptors into pack/pack.lock.json (does not pull upstream updates)
bun run lampasctl resolve

# Validate Fabric metadata, nested JiJ, depends/breaks, Fabric Meta, holds/blacklists, pin drift, staged custom packs, and schemas
bun run lampasctl validate          # pass --skip-meta-check when offline

# Build manifest/{client-manifest.json,server-manifest.json,release.json} and compare with Portal
bun run lampasctl manifest          # also stamps release.json gitCommit when pack/ is clean and committed
bun run lampasctl manifest --channel dev
bun run lampasctl manifest --no-portal-diff

# Compare two manifests
bun run lampasctl diff --from <old-manifest.json> --to manifest/client-manifest.json

# Test headless sync into a local directory
bun run lampasctl install --manifest manifest/client-manifest.json --target ./test-instance/minecraft --verify full
```

- **Portal read gate (`PACK_DEPLOY_TOKEN`):** `lampasctl manifest` sends `PACK_DEPLOY_TOKEN` (from `.env` or shell, never `PACK_PUBLISH_SECRET`) as `Authorization: Bearer` when comparing against the Portal. The Portal requires this token for `dev` and `beta` channels, non-`STABLE` releases, and every `server-manifest`. Without it, gated reads return `401` and appear as `unavailable` / publish status unknown.
- **Validation & CI (`validate-pack.yml`):** `validate` detects descriptor-to-lock source-pin drift across `mods/`, `resourcepacks/`, `shaderpacks/`, and `shaders/`, flags stale orphan entries in `pack.lock.json`, and verifies staged `lampas` resource-pack and shader-pack files exist on disk with matching SHA-256 and size. Pushing to `main` or opening a PR runs `.github/workflows/validate-pack.yml` (`lampasctl` typecheck/tests + `--help` check, and pack validation when `PACK_SUBMODULE_TOKEN` is configured).
- **Server start fallback (`LAMPAS_ALLOW_STALE`):** `lampasctl start` aborts if Portal sync fails unless `--allow-stale` or `LAMPAS_ALLOW_STALE=1` (from env or `<target>/.minecraft-env`) is set.

## 7. Authorization Boundaries

Keep these actions separate and do not run them unless explicitly requested:

1. **Staging & validation** (`add`, `remove`, `check-updates --apply`, `resolve`, `manifest`, `validate`) — local workspace mutations only.
2. **Pack release** (`lampasctl publish`, committing/pushing `pack/`, committing/pushing the `pack` pointer in `lampas-pipeline`, and running `wiki-sync`) — use the `lampas-pipeline-release` skill.
3. **Server deployment** (`lampasctl deploy` / `lampasctl start` / `lampasctl restart`) — requires an explicit target path outside the repository and owner authorization.
