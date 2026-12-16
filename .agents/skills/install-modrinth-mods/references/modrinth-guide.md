# Modrinth & Upstream Integration Reference

This document details how Modrinth, CurseForge, and direct-URL artifacts are declared, version-pinned, held/blacklisted, and resolved in the Lampas Pipeline.

---

## 1. Descriptor Formats

Descriptors live under `pack/mods/<id>.toml`, `pack/shaderpacks/<id>.toml`, or `pack/resourcepacks/<id>.toml`.

### Modrinth (`type = "modrinth"`)

```toml
#:schema ../../schemas/mod.schema.json
name = "Sodium"
side = "client"

[provider]
type = "modrinth"
project_id = "AANobbMI"
version_id = "de406c7a"
```

### CurseForge (`type = "curseforge"`)

```toml
#:schema ../../schemas/mod.schema.json
name = "AppleSkin"
side = "client"

[provider]
type = "curseforge"
project_id = 248787
file_id = 5604145
```

### Direct HTTPS JAR (`type = "direct"`)

```toml
#:schema ../../schemas/mod.schema.json
name = "Some Mod"
side = "both"

[provider]
type = "direct"
url = "https://example.com/files/some-mod-1.0.jar"
sha256 = "0000000000000000000000000000000000000000000000000000000000000000"
filename = "some-mod-1.0.jar"
size = 123456
```

- `resolve` downloads direct artifacts once, verifies `sha256` (and `size`/`sha1` if present), records real `size`, `sha1`, and `sha512`, and caches them under `.lampas/cache/sha256/`.
- `check-updates` skips `direct` artifacts.

---

## 2. Version Pinning Syntax Supported by `lampasctl add`

| Method                                | Example Command                                                               | Notes                                                            |
| :------------------------------------ | :---------------------------------------------------------------------------- | :--------------------------------------------------------------- |
| **Inline `@` syntax**                 | `bun run lampasctl add appleskin@2.5.1`                                       | Pinned to version `2.5.1`                                        |
| **Inline `:` syntax**                 | `bun run lampasctl add iris:1.7.0`                                            | Pinned to version `1.7.0`                                        |
| **Inline `==` syntax**                | `bun run lampasctl add ferritecore==6.0.1`                                    | Pinned to version `6.0.1`                                        |
| **Version Flag (`-v` / `--version`)** | `bun run lampasctl add sodium -v 0.6.13`                                      | Modrinth version string/ID or numeric CurseForge file ID         |
| **Direct Version URL**                | `bun run lampasctl add https://modrinth.com/version/v9e8X1z`                  | Auto-detects project ID and version ID                           |
| **Project Version URL**               | `bun run lampasctl add https://modrinth.com/mod/sodium/version/mc26.2-0.6.13` | Auto-extracts slug and version number                            |
| **Omitted Version**                   | `bun run lampasctl add sodium`                                                | Resolves latest compatible release for Minecraft 26.2 and Fabric |

---

## 3. Side Detection & Resource Pack Wiring

When `--side` is omitted on a Modrinth add, `lampasctl` inspects Modrinth metadata:

- `server_side == "unsupported"` -> `client`
- `client_side == "unsupported"` -> `server`
- Otherwise -> `both`

Shaders (`pack/shaderpacks/*.toml`) and resource packs (`pack/resourcepacks/*.toml`) are forced to `side = "client"`.

Resource packs must have a single delivery owner in `pack/pack.toml`:

- **Launcher-managed:** listed in `[launcher.resourcepacks].required` (order matters: base packs before extensions).
- **Server-enforced:** referenced by `[server.resourcepack].artifact` (excluded from `files[]`). `lampasctl validate` rejects any artifact listed in both.

---

## 4. Holds (`[[hold]]`) vs. Blacklists (`[[blacklist]]`) in `pack/pack.toml`

- Use `[[hold]]` (`mod_id`, `reason`) to keep an installed descriptor pinned at its current version. `check-updates` skips it and `--force` does not release it. `mod_id` must match the exact case-sensitive descriptor basename.
- Use `[[blacklist]]` (`scope = "mod_id" | "project_id" | "version_id"`, `provider`, `id`, `reason`) to block unwanted upstream projects or releases. `validate` rejects any installed descriptor or lock entry matching a blacklist rule.
