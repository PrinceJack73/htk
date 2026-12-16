# Build HTK for Windows x64 (release) and package a runnable folder + zip.
#
# Requirements:
#   - Flutter SDK with Windows desktop support and Visual Studio C++ tools
#   - Rust MSVC toolchain (stable-x86_64-pc-windows-msvc or default host)
#   - protoc (Google.Protobuf); `winget install Google.Protobuf` or set PROTOC
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File tool\build_windows.ps1
param(
  [switch]$NoPackage
)

$ErrorActionPreference = "Stop"
$desktop = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$repo = (Resolve-Path (Join-Path $desktop "..\..")).Path
$core = Join-Path $repo "core"

function Find-Protoc {
  if ($env:PROTOC -and (Test-Path -LiteralPath $env:PROTOC)) {
    return $env:PROTOC
  }
  $command = Get-Command protoc.exe -ErrorAction SilentlyContinue
  if (-not $command) { $command = Get-Command protoc -ErrorAction SilentlyContinue }
  if ($command) { return $command.Source }
  $winget = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
  if (Test-Path -LiteralPath $winget) {
    $candidate = Get-ChildItem -Path $winget -Filter protoc.exe -Recurse -ErrorAction SilentlyContinue |
      Sort-Object FullName -Descending | Select-Object -First 1
    if ($candidate) { return $candidate.FullName }
  }
  throw "protoc was not found. Install it with 'winget install Google.Protobuf' or set PROTOC to protoc.exe."
}

function Get-MsvcToolchain {
  $lines = & rustup toolchain list 2>$null
  $msvc = $lines | Where-Object { $_ -match '^(\S+)-x86_64-pc-windows-msvc' } |
    ForEach-Object { ($_ -split '\s+')[0] } | Select-Object -First 1
  if ($msvc) { return $msvc }
  $hostLine = (& rustc -vV 2>$null | Select-String '^host:').Line
  if ($hostLine -match 'windows-msvc') { return $null }
  throw "An MSVC Rust toolchain is required on Windows. Install it with: rustup toolchain install stable-x86_64-pc-windows-msvc"
}

$protoc = Find-Protoc
$env:PROTOC = $protoc
$env:PATH = "$(Split-Path $protoc);$env:PATH"
$toolchain = Get-MsvcToolchain
Write-Host "protoc: $protoc"
Write-Host "Rust toolchain: $(if ($toolchain) { $toolchain } else { 'default (MSVC)' })"

Write-Host "`n[1/3] Building the htk daemon (release)..."
Push-Location $core
try {
  if ($toolchain) {
    & cargo "+$toolchain" build --release -p htk-cli
  } else {
    & cargo build --release -p htk-cli
  }
  if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE" }
} finally {
  Pop-Location
}
$daemon = Join-Path $core "target\release\htk.exe"
if (-not (Test-Path -LiteralPath $daemon)) { throw "Daemon binary missing at $daemon" }

Write-Host "`n[2/3] Building the Flutter Windows app (release)..."
Push-Location $desktop
try {
  & flutter build windows --release
  if ($LASTEXITCODE -ne 0) { throw "flutter build failed with exit code $LASTEXITCODE" }
} finally {
  Pop-Location
}
$release = Join-Path $desktop "build\windows\x64\runner\Release"
if (-not (Test-Path -LiteralPath (Join-Path $release "htk.exe"))) {
  throw "Release output is missing the bundled htk.exe daemon"
}
Write-Host "Built: $(Join-Path $release 'htk_desktop.exe')"

if ($NoPackage) { return }

Write-Host "`n[3/3] Packaging the Windows release bundle under dist\..."
$pubspec = Get-Content (Join-Path $desktop "pubspec.yaml") -Raw
$version = if ($pubspec -match '(?m)^version:\s*([0-9]+\.[0-9]+\.[0-9]+)') { $Matches[1] } else { "dev" }
$dist = Join-Path $repo "dist"
$bundleName = "htk-$version-windows-x64"
$bundle = Join-Path $dist $bundleName
$zip = Join-Path $dist "$bundleName.zip"
if (Test-Path -LiteralPath $bundle) { Remove-Item -LiteralPath $bundle -Recurse -Force }
if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
New-Item -ItemType Directory -Path $bundle -Force | Out-Null
Copy-Item -Path (Join-Path $release "*") -Destination $bundle -Recurse -Force

@"
HTK $version - Windows x64
================================

Run htk_desktop.exe. It starts the bundled htk.exe daemon on 127.0.0.1:8090
(proxy 127.0.0.1:8081, HTTP/3 127.0.0.1:8443) and stops a daemon it started
when the app quits.

First run:
  1. Open System in the app.
  2. Enable proxy for the current Windows user.
  3. Trust CA (confirm the Windows Security Warning dialog).

Local state lives in %USERPROFILE%\.htk (config, capture, CA, token, store).
If the app is closed while the system proxy is still on, recover from a
terminal next to these files:
  .\htk.exe system-proxy off

Close-to-tray keeps HTK in the notification area; quit from the tray menu to
stop the proxy and the owned daemon cleanly.
"@ | Set-Content -LiteralPath (Join-Path $bundle "README.txt") -Encoding UTF8

Compress-Archive -Path (Join-Path $bundle "*") -DestinationPath $zip -CompressionLevel Optimal
$zipInfo = Get-Item -LiteralPath $zip
Write-Host "Bundle: $bundle"
Write-Host "Zip:    $zip ($([math]::Round($zipInfo.Length / 1MB, 1)) MB)"
