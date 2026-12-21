---
name: bitchord-release-build
description: Build BitChord Desktop Windows production installers (.exe NSIS and .msi) and publish a GitHub Release.
---

# BitChord Desktop Windows Release Build

Follow these steps to build production Windows installers cleanly:

1. **Stop running instances (prevents `os error 32` file lock on `target\release`):**
   ```powershell
   Get-Process -Name "*bitchord*" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
   ```

2. **Build the frontend bundle:**
   ```powershell
   pnpm --dir web --filter @bitchord/app build
   ```

3. **Build Tauri release binary & installers (`nsis` + `msi`):**
   Ensure `C:\mingw64\bin` and `$env:USERPROFILE\.cargo\bin` are in `PATH`, and pass a temporary config overriding `beforeBuildCommand` to `""` (prevents `pnpm --dir ../web` from resolving into `BitChord-main/web`):
   ```powershell
   $cfg = Join-Path $env:TEMP "tauri-nobuild.json"
   '{"build":{"beforeBuildCommand":""}}' | Set-Content -Path $cfg -Encoding UTF8
   $env:PATH = "$env:USERPROFILE\.cargo\bin;C:\mingw64\bin;$env:PATH"
   npx --yes @tauri-apps/cli@2 build --ci -c $cfg
   Remove-Item $cfg -ErrorAction SilentlyContinue
   ```

4. **Verify Zero External MinGW Runtime DLLs (prevents `0xc000007b` on other PCs):**
   ```powershell
   $bad = C:\mingw64\bin\objdump.exe -p "target\release\bitchord-desktop.exe" | Select-String "DLL Name:" | Where-Object { $_.Line -match "libstdc\+\+|libgcc|libwinpthread" }
   if ($bad) { throw "Forbidden dynamic MinGW DLL imports found: $($bad -join ', ')" }
   ```

5. **Verify output installers & build Web OTA manifest:**
   - `target\release\bundle\nsis\BitChord_<version>_x64-setup.exe`
   - `target\release\bundle\msi\BitChord_<version>_x64_en-US.msi`
   - Build the lightweight Web OTA bundle (`*.onnx` and `*.wasm` excluded) and `update-manifest.json`:
     ```powershell
     powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-web-ota.ps1 -Version <version> -InstallerPath "target\release\bundle\nsis\BitChord_<version>_x64-setup.exe"
     ```
   - Outputs: `target\release\bundle\ota\bitchord-web-<version>.zip` and `target\release\bundle\ota\update-manifest.json`.

6. **Publish GitHub Release:**
   Write clear, user-friendly release notes (avoiding raw internal filenames) to a UTF-8 Markdown file (`release-notes.md`), then create the release:
   ```markdown
   ### What's Changed
   - **<Feature/Fix Title>:** <Clear 1-sentence explanation of what changed for the user.>

   ### Windows x64 Installers
   - `BitChord_<version>_x64-setup.exe` - Standard Windows Installer (NSIS)
   - `BitChord_<version>_x64_en-US.msi` - Enterprise / Windows Installer (MSI)
   ```
   ```powershell
   gh release create v<version> "target\release\bundle\nsis\BitChord_<version>_x64-setup.exe" "target\release\bundle\msi\BitChord_<version>_x64_en-US.msi" "target\release\bundle\ota\bitchord-web-<version>.zip" "target\release\bundle\ota\update-manifest.json" --title "BitChord Desktop v<version>" --notes-file release-notes.md
   Remove-Item release-notes.md -ErrorAction SilentlyContinue
   ```
