param(
  [Parameter(Mandatory = $true)][string]$Version,
  [string]$OutDir = "target\release\bundle\ota",
  [string]$DistDir = "web\app\dist",
  [string]$InstallerPath = ""
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$repoRoot = (Get-Location).Path
$cleanVersion = $Version.TrimStart('v', 'V')

function Get-NativeHash([string]$root) {
  $candidates = New-Object System.Collections.Generic.List[string]
  foreach ($rel in @('Cargo.toml', 'Cargo.lock', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/build.rs')) {
    $full = Join-Path $root ($rel -replace '/', '\')
    if (Test-Path -LiteralPath $full -PathType Leaf) { $candidates.Add($full) }
  }
  foreach ($dirRel in @('src-tauri/src', 'crates')) {
    $dirFull = Join-Path $root ($dirRel -replace '/', '\')
    if (-not (Test-Path -LiteralPath $dirFull)) { continue }
    Get-ChildItem -LiteralPath $dirFull -Recurse -File | ForEach-Object {
      $p = $_.FullName
      if ($p -match '\\(target|node_modules|dist|\.git)\\') { return }
      if ($_.Extension -eq '.rs' -or $_.Name -eq 'Cargo.toml') {
        $candidates.Add($p)
      }
    }
  }

  # Match Rust str::cmp (UTF-8 ordinal sort) instead of PowerShell culture sort.
  $pairs = New-Object 'System.Collections.Generic.SortedDictionary[string,string]' ([System.StringComparer]::Ordinal)
  foreach ($full in $candidates) {
    $rel = $full.Substring($root.Length).TrimStart('\', '/') -replace '\\', '/'
    $pairs[$rel] = $full
  }

  $sha = [System.Security.Cryptography.SHA256]::Create()
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  $nl = [byte[]]@(10)
  try {
    foreach ($kv in $pairs.GetEnumerator()) {
      $raw = [System.IO.File]::ReadAllBytes($kv.Value)
      $ms = New-Object System.IO.MemoryStream($raw.Length)
      for ($i = 0; $i -lt $raw.Length; $i++) {
        if ($raw[$i] -eq 13 -and ($i + 1) -lt $raw.Length -and $raw[$i + 1] -eq 10) { continue }
        $ms.WriteByte($raw[$i])
      }
      $norm = $ms.ToArray()
      $ms.Dispose()
      $relBytes = $utf8.GetBytes($kv.Key)
      [void]$sha.TransformBlock($relBytes, 0, $relBytes.Length, $null, 0)
      [void]$sha.TransformBlock($nl, 0, 1, $null, 0)
      [void]$sha.TransformBlock($norm, 0, $norm.Length, $null, 0)
      [void]$sha.TransformBlock($nl, 0, 1, $null, 0)
    }
    [void]$sha.TransformFinalBlock([byte[]]@(), 0, 0)
    return ([BitConverter]::ToString($sha.Hash) -replace '-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

$distFull = (Resolve-Path -LiteralPath $DistDir).Path
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$outFull = (Resolve-Path -LiteralPath $OutDir).Path

$zipName = "bitchord-web-$cleanVersion.zip"
$zipPath = Join-Path $outFull $zipName
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }

$zipStream = [System.IO.File]::Open($zipPath, [System.IO.FileMode]::CreateNew)
$archive = New-Object System.IO.Compression.ZipArchive($zipStream, [System.IO.Compression.ZipArchiveMode]::Create, $false)
try {
  Get-ChildItem -LiteralPath $distFull -Recurse -File | ForEach-Object {
    # Skip heavy unchanged ML/WASM assets so web OTA patches stay small.
    if ($_.Extension -in @('.onnx', '.wasm')) { return }
    $entryName = $_.FullName.Substring($distFull.Length).TrimStart('\', '/') -replace '\\', '/'
    [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
      $archive,
      $_.FullName,
      $entryName,
      [System.IO.Compression.CompressionLevel]::Optimal
    )
  }
} finally {
  $archive.Dispose()
  $zipStream.Dispose()
}

$zipHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
$zipSize = (Get-Item -LiteralPath $zipPath).Length
$nativeHash = Get-NativeHash -root $repoRoot

$instFileName = $null
$instSha256 = $null
if ($InstallerPath -and (Test-Path -LiteralPath $InstallerPath)) {
  $instFileName = Split-Path -Leaf $InstallerPath
  $instSha256 = (Get-FileHash -LiteralPath $InstallerPath -Algorithm SHA256).Hash.ToLowerInvariant()
}

$manifest = [ordered]@{
  version           = $cleanVersion
  nativeVersion     = $cleanVersion
  nativeHash        = $nativeHash
  webBundleFileName = $zipName
  webBundleSha256   = $zipHash
  webBundleSize     = $zipSize
  installerFileName = $instFileName
  installerSha256   = $instSha256
}

$manifestPath = Join-Path $outFull 'update-manifest.json'
$manifest | ConvertTo-Json -Depth 4 | Set-Content -Path $manifestPath -Encoding UTF8

Write-Host "Built Web OTA bundle: $zipPath ($([math]::Round($zipSize / 1MB, 2)) MB)"
Write-Host "Built update manifest: $manifestPath (nativeHash=$nativeHash)"
