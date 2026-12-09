# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**antigravity-nix** is an auto-updating Nix Flake that packages Google Antigravity (a proprietary agentic AI platform) for NixOS and Darwin systems. It uses API endpoints to detect new versions of the Base App, IDE, and CLI tools, automatically creating PRs with updates daily at 07:00 UTC.

**Key Challenge**: The Antigravity GUI distributions are binaries that require a standard Linux filesystem layout, which conflicts with NixOS's unique structure. This is solved using `buildFHSEnv` or `autoPatchelfHook` in a multi-component architecture.

## Architecture

### Component-Based Packaging

The flake now supports three discrete packages under the `pkgs/` directory:
1. `google-antigravity` (`pkgs/google-antigravity2.nix`): The default package, for the Antigravity 2.0 Base App.
2. `google-antigravity-ide` (`pkgs/google-antigravity-ide.nix`): The Antigravity IDE.
3. `google-antigravity-cli` (`pkgs/cli.nix`): The lightweight `agy` terminal CLI.

The GUI packages share the heavy-lifting extraction and FHS-wrapping logic via `pkgs/package.nix`.

### Browser Integration Strategy

Antigravity GUI apps require a Chromium-based browser for features like `/browser` automation. The `package.nix` wrapper:
- Takes the browser from `browserPkg` (defaults to `google-chrome` on `x86_64-linux` and `chromium` on `aarch64-linux`). At runtime it prefers `/run/current-system/sw/bin/<mainProgram>` and falls back to `lib.getExe browserPkg`: the browser opens the user's live profile, so it must match the version the user runs, and this flake's nixpkgs pin can lag behind it.
- Supports arbitrary browser packages (`pkgs.chromium`, `pkgs.brave`, `pkgs.vivaldi`) via `browserPkg` and `browserProfileDir` overrides. `browserProfileDir` has defaults only for known browsers and throws for others, so a browser is never pointed at another browser's profile.
- Ensures extensions installed in the user's browser profile are available (`useUserProfile = true`).
- Sets `CHROME_BIN` and `CHROME_PATH` environment variables.
- Creates a `DevToolsActivePort` symlink in `~/.config/google-chrome` from the app launchers (`linkDevToolsPort`) when the profile directory is elsewhere, because the bundled `chrome-devtools-mcp` reads the port file from Google Chrome's config directory. It never replaces a real file and is skipped when `useUserProfile = false`.
- Exposes both `google-chrome-stable` and `google-chrome` on `PATH` via `chrome-wrapper` (matching upstream Linux packaging and tooling discovery fallbacks like Puppeteer/Selenium). In the FHS env the wrapper is `lib.hiPrio` so it wins over `google-chrome`'s own binaries of the same name.

### Version Detection Architecture

The update workflow uses API requests (via `curl` and `jq`) to Google Cloud Run endpoints to fetch the latest builds:

- `scripts/check-version.sh`: Quick API queries to determine if any component has an update
- `scripts/update-version.sh`: Full update process (version + hash verification via `nix-prefetch-url`)
- `artifacts/versions.json`: The source-of-truth JSON dictionary holding resolved URLs and SRI hashes for every component and platform

**Important**: Web scraping via Playwright has been completely removed in favor of direct API interaction.

## Common Commands

### Building and Testing

```bash
# Build the default package (Base App)
nix build .#default

# Test run without installing
nix run .#default

# Build and check flake
nix flake check

# Build the CLI
nix build .#google-antigravity-cli
```

### Version Management

```bash
# Enter the dev shell with necessary tools (jq, curl, gh)
nix develop

# Check for new version (no changes)
./scripts/check-version.sh

# Update to latest version (modifies versions.json, builds, commits)
./scripts/update-version.sh
```

### GitHub Workflows

**Manual triggers via `gh` CLI**:

```bash
# Manually trigger update workflow
gh workflow run update.yml

# View workflow runs
gh run list --workflow=update.yml
gh run view <run-id>
```

## Important Implementation Details

### Hash Updates

When updating versions in `artifacts/versions.json`, hashes must be converted to SRI format:

1. Download with `nix-prefetch-url` to get the base hash
2. Convert to SRI format with `nix hash to-sri`
3. Update `artifacts/versions.json` with the SRI hash (`sha256-...` or `sha512-...`)

**Never** use fake/placeholder hashes. The `update.yml` workflow runs `nix flake check` + `nix build` on the updated packages before opening a PR (and `scripts/test.mjs` does the same locally), so a wrong hash fails CI rather than reaching users.

### FHS Environment Dependencies

The `targetPkgs` list in `pkgs/package.nix` includes all libraries the GUI apps need. If adding new dependencies:

- Include both the library and its transitive dependencies
- Add X11 libraries with `xorg.` prefix
- Include `stdenv.cc.cc.lib` for C++ standard library
- Test on a minimal NixOS system, not just your development machine

### Workflow Integration

The four workflows work together:

1. **update.yml**: Runs daily at 07:00 UTC; on a version change it runs `nix flake check` + `nix build` (default, IDE, no-FHS IDE, CLI) to verify the new hashes and the IDE patches, then opens the PR with a token of the updater GitHub App (secrets `UPDATER_APP_CLIENT_ID` and `UPDATER_APP_PRIVATE_KEY`), waits for the PR's own `pull_request` CI run and squash-merges it once the `Linux (x86_64)` job passes. A `macOS (aarch64)` failure does not hold back the merge, but it fails the run. The App is needed because a PR opened with `GITHUB_TOKEN` is authored by `github-actions[bot]`, whose `pull_request` runs wait for a user's approval (`action_required`), and check runs from a `workflow_dispatch` run do not count as a PR's checks.
2. **ci.yml**: Builds and tests on Linux and macOS for PRs, pushes to master and manual dispatches. A ruleset on master requires its `Linux (x86_64)` check. `macOS (aarch64)` reports but does not gate, so a darwin-only break never holds back a Linux update.
3. **release.yml**: Triggers when update.yml completes, green or red (and on pushes to master that change `artifacts/versions.json`), creates GitHub releases. This is why update.yml waits for the merge instead of using auto-merge.
4. **cleanup-branches.yml**: Deletes merged `auto-update/*` branches (weekly; bot merges trigger no `pull_request` event)

**Release workflow** (release.yml) creates a release only when the tag `v<app version>` does not exist yet.

## Testing Checklist

Before committing changes to packaging:

```bash
# 1. Verify build succeeds
nix build .#default --rebuild

# 2. Verify the binary exists (do NOT run `antigravity --version`:
#    since app 2.8.1 it launches the GUI instead of printing a version)
test -x ./result/bin/antigravity

# 3. Verify flake metadata
nix flake metadata

# 4. Check for evaluation errors
nix flake check

# 5. Test CLI (on Linux bin/agy adds its sandbox rules to ~/.gemini/antigravity-cli/settings.json)
nix run .#google-antigravity-cli -- --version

# 6. Full integration test (builds all 5 packages + smoke-checks the binaries)
node scripts/test.mjs
```

## Common Issues

### "Could not find Chrome" or browser connection errors

The packaging sets `CHROME_BIN`/`CHROME_PATH` to `chrome-wrapper` and exposes both `google-chrome-stable` and `google-chrome` on `PATH`. If Antigravity or `/browser` cannot find or connect to the browser:

1. Verify `browserPkg` evaluates and is permitted (e.g., `allowUnfree = true` when using default `google-chrome` on `x86_64-linux`, or override with `browserPkg = pkgs.chromium`).
2. If using an alternative browser (Brave, Vivaldi), verify `browserProfileDir` points to the correct profile directory and that `~/.config/google-chrome/DevToolsActivePort` is a symlink into it. A regular file at that path (left by Google Chrome) blocks the link; the launcher prints a warning to stderr.
3. Check the wrapper script: `CHROME_BIN=/path/to/wrapper/bin/google-chrome-stable /path/to/wrapper/bin/google-chrome-stable --version`.

### IDE no-FHS build fails with "expected one match of … in resources/app/extensions/agy/vscode/extension.js"

The no-FHS IDE patches the minified agy extension so it spawns the Nix-built `agy` instead of downloading one into `~/.gemini/bin` (issue #145). The patch anchors on the `binaryAcquirer` and `getInstalledTargetPath()` class members. When an IDE update renames or restructures them, the build fails, and so does update.yml's "Verify packages build" step, holding back every component's update. Find the new code path (search `extension.js` for `".gemini","bin"`) and update the anchors in `pkgs/package.nix`.

### `agy` sandboxed commands fail with "connecting to sandbox server" (`sbox: exec /proc/self/exe` in `cli.log`)

agy's Linux terminal sandbox is a mount namespace with the workspace, the FHS system directories and the paths in `read_file(...)` and `write_file(...)` allow rules, so it cannot see `/nix/store` (issue #167). On Linux `bin/agy` is a launcher (`pkgs/agy-wrapper.sh`) that adds read-only rules for the store and the profile links to `permissions.allow` in `~/.gemini/antigravity-cli/settings.json`. The binary is `libexec/agy` (`passthru.unwrapped`); the agy extension of the no-FHS IDE spawns it directly, so the IDE's backend does not run the launcher. The rules are saved instead of passed with `--settings`, because a `--settings` permission list replaces the saved list of the same name and only the last `--settings` argument counts (agy 1.5.27).

`scripts/check-cli-launcher.mjs` (run by `scripts/test.mjs`) has two parts. `checkCliLauncher` runs a copy of the launcher against a stub and checks what it writes and what it hands to the binary. `checkAgyLoadsRules` starts the real `bin/agy` on an empty stream-json input and reads the `CLI settings initialized: permissions=...` line of `cli.log`. By hand: `: | DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent agy --input-format stream-json --output-format stream-json`. The empty pipe means no turn and no model request; with `/dev/null` or a terminal on stdin a signed-out agy starts an interactive sign-in instead. The bus address keeps agy from the keyring, so it stays signed out. Neither starts the sandbox, which needs a signed-in agy. When the second part fails after a CLI update, agy has changed where it reads its permissions or how it logs them: find out which before changing the check.

### Update run fails after opening a PR

The "Wait for the PR's CI and merge it" step failed. "No pull_request CI run" means the PR's CI never started: check that the PR author is the updater App, not `github-actions[bot]`. If `macOS (aarch64)` failed, the PR is already merged: fix the darwin packaging in a new PR. Otherwise Linux CI is red on the PR, or the merge was refused, and the PR stays open. Fix the cause and re-run update.yml (`gh workflow run update.yml`): it finds the same branch and dispatches CI again.

### Workflow doesn't create PR

Check GitHub Actions logs. Common causes:

1. Version hasn't changed (intentional - exits cleanly)
2. Build failed (hash mismatch or missing dependencies)
3. Permissions issue (workflow needs `contents: write`)
4. "Get updater App token" failed: the updater App is not installed on the repository, or a secret is missing

## Updating This Package

### For New Antigravity Versions

The automated workflow handles this. To manually update:

```bash
./scripts/update-version.sh
# Reviews output, commits if successful
git push
```

### For Packaging Changes

When modifying `pkgs/*.nix` or `flake.nix`:

1. Test locally with multiple build approaches (FHS and no-FHS)
2. Verify the FHS environment includes all necessary libraries
3. Test with `nix run .#default` on a clean NixOS VM if possible
4. Check that the desktop entry works (`antigravity-ide` or `antigravity` command)

### For Workflow Changes

When modifying `.github/workflows/*.yml`:

1. Test with `gh workflow run <workflow>.yml`
2. Check workflow syntax: `gh workflow view <workflow>.yml`
3. Monitor with `gh run list --workflow=<workflow>.yml`
4. Validate secrets/permissions are correct
