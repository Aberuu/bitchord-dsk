---
trigger: model_decision
description: Apply when the user asks to push, bump version, or create a release for bitchord-dsk.
---

# Push, SemVer Versioning & Release Workflow

Whenever the user asks to `push` (or `push 1`, `push 2`, `push 3`, `push 4`) in this repository:

1. **Inspect Changes & Classify `X.YA.Z` SemVer (`MAJOR = X`, `MINOR = YA`, `PATCH = Z`):**
   - Run `git status -sb`, `git diff --stat`, and inspect the changed code to understand the real scope of the update.
   - Always use 2 digits for `YA` (`MINOR`, e.g., `1.60.x` onward; if migrating from single-digit `1.6.0`, treat it as `Y=6, A=0`).
   - **Explicit Shorthand Overrides (when user specifies a number):**
     - `push 1` → Bump **`X`** (Mayor, resets `YA=00, Z=0`, e.g. `2.00.0`)
     - `push 2` → Bump **`Y`** (Large Milestone, resets `A=0, Z=0`, e.g. `1.70.0`)
     - `push 3` → Bump **`A`** (Medium Feature, resets `Z=0`, e.g. `1.61.0`; rolls `A=9` -> `Y+1, A=0`)
     - `push 4` → Bump **`Z`** (Minor / Patch, e.g. `1.60.1`)
   - **Auto-Classification (when user says plain `push`):**
     - **`Z` (`push 4`):** Bugfix, refactor, UI polish, docs, or tests.
     - **`A` (`push 3`):** New feature or significant single-module enhancement.
     - **`Y` (`push 2`):** Large multi-module feature or major milestone release.
     - **`X` (`push 1`):** Major architectural overhaul, massive new core crate, or breaking change.

2. **Bump Version Across Manifests:**
   - Update the version in:
     - `Cargo.toml` (`[workspace.package].version`)
     - `src-tauri/tauri.conf.json` (`version`)
     - `web/package.json` (`version`)
     - `web/app/package.json` (`version`)

3. **Always Update `README.md`:**
   - Update the `Release` and `Status` badges, `Release & Feature Status` table, and add an entry under `## 📦 Release History` for `vX.Y.Z`.

4. **Commit, Tag & Push:**
   - Stage changes, commit, create annotated tag `vX.Y.Z`, and push `main` + `vX.Y.Z` to `origin`.

5. **Always Build & Publish GitHub Release:**
   - For **every** versioned push (**Minor**, **Medium**, and **Mayor**), run the production Windows build using the `bitchord-release-build` skill and publish a GitHub Release (`gh release create vX.Y.Z ...`) with the `.exe` and `.msi` installers attached.
   - Write release notes in clear, user-friendly language (explaining what changed for the user rather than listing raw internal code filenames), following the template in `bitchord-release-build`.
