# Builds the Windows installer people download: release\installer\Anti Horizon Launcher Setup.exe.
# It is meant to stay the same file for years, so build it again only when the installer itself has to change.
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot
# The folder names of this computer stay out of the file.
$env:RUSTFLAGS = "-C target-feature=+crt-static --remap-path-prefix=$env:USERPROFILE=home --remap-path-prefix=$PSScriptRoot=installer"
Push-Location $PSScriptRoot
try {
  cargo build --release --locked
  if ($LASTEXITCODE -ne 0) { throw "The build failed." }
} finally { Pop-Location; Remove-Item Env:RUSTFLAGS }
$out = Join-Path $root "release\installer"
New-Item -ItemType Directory -Force $out | Out-Null
$exe = Join-Path $out "Anti Horizon Launcher Setup.exe"
Copy-Item "$PSScriptRoot\target\release\anti-horizon-installer.exe" $exe
Get-FileHash $exe -Algorithm SHA256 | Select-Object -ExpandProperty Hash
