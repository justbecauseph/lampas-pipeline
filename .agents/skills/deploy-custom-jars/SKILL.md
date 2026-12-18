---
name: deploy-custom-jars
description: >-
  Stage, update, or remove custom or in-house JAR mods in the Lampas modpack pipeline using
  `lampasctl`, regenerate `pack.lock.json` and manifests, and validate pack integrity. Use when
  adding, updating, or removing local `pack/custom/*.jar` artifacts; for full pack releases see
  `lampas-pipeline-release`.
---

# Deploy Custom JARs

Stage, update, or remove custom `.jar` mods in `lampas-pipeline/pack/` using `lampasctl`.

> [!NOTE]
> `pack/` is a git submodule of the private `justbecauseph/lampas2-pack` repository, and `manifest/` is gitignored. Changes show in `git -C pack status`, while `lampas-pipeline` shows only a modified `pack` pointer. Commit and push inside `pack/` (on `main`) first, then commit the updated `pack` pointer in `lampas-pipeline`.

## 1. Preflight

Run all commands from the `lampas-pipeline` root:

```powershell
git status --short --branch
git -C pack status --short --branch
git -C pack switch main
```

- `git submodule update` leaves `pack/` on a detached `HEAD`; run `git -C pack switch main` before editing.
- Use `bun run lampasctl help` or `bun run lampasctl <command> --help` (`-h` / `help <command>`) for CLI usage.
- Pass `--verbose` (for example `bun run lampasctl --verbose resolve`) for per-artifact output.

## 2. Add, Update, or Remove a Custom JAR

### Add a New Custom JAR

```powershell
bun run lampasctl add ./path/to/my-custom-mod.jar --side <client|server|both>
bun run lampasctl validate
```

`lampasctl add` copies the JAR into `pack/custom/`, writes `pack/mods/<sanitized-filename>.toml` (`[provider] type = "lampas"`), resolves `pack/pack.lock.json`, and rebuilds `manifest/`. Always run `bun run lampasctl validate` afterward.

### Update an Existing Custom JAR (Preserve Descriptor ID)

When updating an existing custom artifact, keep its stable descriptor ID in `pack/mods/<artifact-id>.toml`:

1. Find the matching descriptor (`[provider] type = "lampas"` and `file = "custom/...jar"`).
2. Copy the new JAR into `pack/custom/`.
3. If the filename changed (for example a version bump), update only `name` and `provider.file` in `pack/mods/<artifact-id>.toml` while preserving the file's ID, `side`, `type`, and `notes`. Do **not** run `lampasctl add` on a renamed JAR because it creates a second descriptor ID.
4. Regenerate and validate:

   ```powershell
   bun run lampasctl resolve
   bun run lampasctl manifest
   bun run lampasctl validate
   ```

5. Delete the old JAR from `pack/custom/` only after confirming no descriptor or `pack/pack.lock.json` entry still references it.

### Remove a Custom JAR

```powershell
bun run lampasctl remove <mod-id>
```

Then delete the unreferenced JAR from `pack/custom/`, remove any matching `[[hold]]` entry in `pack/pack.toml` (`validate` fails on unmatched holds), and run `bun run lampasctl validate`.

### Side Selection Guidelines

- **`side = "both"`**: Synced gameplay mechanics, custom network protocol mods (`lampas-core`), blocks, entities, items.
- **`side = "client"`**: Client-only visual tweaks, HUD enhancements, GUI mods, sound filters.
- **`side = "server"`**: Server-side optimization patches, admin tools, logging, dedicated server worldgen.

## 3. Validation & Manifests

- `bun run lampasctl validate` verifies `fabric.mod.json` and nested jar-in-jar (`jars`) dependencies/breaks per side, checks Fabric Meta compatibility (`--skip-meta-check` when offline), checks `[[hold]]` / `[[blacklist]]` rules, detects descriptor-to-lock source-pin drift and stale lock entries across `mods/`, `resourcepacks/`, `shaderpacks/`, and `shaders/`, verifies staged `lampas` resource-pack/shader-pack hashes and sizes, and validates manifest schemas and protected paths.
- `bun run lampasctl manifest` uses `[portal] base_url` from `pack/pack.toml` (`https://dev.lampas.town`), writes `manifest/{client-manifest.json,server-manifest.json,release.json}` (stamping `gitCommit` when `pack/` is clean), and prints a Portal diff against `stable` (or `--channel dev|beta|stable`, skipped with `--no-portal-diff`). Portal comparison reads use `PACK_DEPLOY_TOKEN` from `.env`/shell (never `PACK_PUBLISH_SECRET`).
- **Optional local Portal manifests:** Only when testing against a local Portal (`http://localhost:3000`), run `bun run manifest:dual` or `bun run lampasctl manifest --portal http://localhost:3000 --out ./manifest/localhost`.
- **Optional local sync test:**

  ```powershell
  bun run lampasctl install --manifest ./manifest/client-manifest.json --target ./test-instance/minecraft --verify full
  ```

## 4. Authorization Boundaries

Staging, resolving, and validating do not authorize publishing, committing, pushing, or deploying:

- **Portal publish & git release:** Follow `lampas-pipeline-release` (`bun run lampasctl publish --portal https://dev.lampas.town` reads `PACK_PUBLISH_SECRET` from `.env`; never print or pass secrets on the CLI unless explicitly required).
- **Helper script:** `bun run .agents/skills/deploy-custom-jars/scripts/deploy-custom-jar.ts <path-to-jar> --side <client|server|both>` wraps `lampasctl add` and `lampasctl validate` (pass `--dual` only when you also need `manifest/localhost`).

## References & Scripts

- [Custom JARs Architecture & Reference](./references/custom-jars-guide.md)
- [Deploy Custom JAR Script](./scripts/deploy-custom-jar.ts)
- [Dual Manifest Generator Script](./scripts/generate-manifests.ts)
