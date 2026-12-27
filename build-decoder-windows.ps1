$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$BuildDir = Join-Path $Root '.build\blackbox-tools'
$BinDir = Join-Path $Root 'bin'

New-Item -ItemType Directory -Force -Path $BinDir, (Join-Path $Root '.build') | Out-Null
if (-not (Test-Path (Join-Path $BuildDir '.git'))) {
  git clone --depth 1 https://github.com/betaflight/blackbox-tools.git $BuildDir
} else {
  git -C $BuildDir pull --ff-only
}

$Solution = Join-Path $BuildDir 'visual-studio\Baseflight blackbox tools.sln'
& msbuild $Solution /m /p:Configuration=Release /p:Platform=Win32
if ($LASTEXITCODE -ne 0) { throw "MSBuild failed with exit code $LASTEXITCODE" }

$Executable = Get-ChildItem -Path (Join-Path $BuildDir 'visual-studio') -Filter 'blackbox_decode.exe' -Recurse |
  Where-Object { $_.FullName -notmatch '\\obj\\' } | Select-Object -First 1
if (-not $Executable) { throw 'Build succeeded but blackbox_decode.exe was not found.' }
Copy-Item $Executable.FullName (Join-Path $BinDir 'blackbox_decode.exe') -Force
Write-Host "Built $(Join-Path $BinDir 'blackbox_decode.exe')"
