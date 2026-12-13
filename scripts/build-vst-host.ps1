# Builds the VST host helper (vst-host/ -> vst-host/build/refthing-vst-host.exe).
#
#   powershell -ExecutionPolicy Bypass -File scripts\build-vst-host.ps1
#   npm run build:vst
#
# Needs the MSVC C++ toolchain: Visual Studio (or the Build Tools) with the
# "Desktop development with C++" workload. CMake and Ninja are taken from
# PATH, or from that Visual Studio install. The first build downloads JUCE
# (pinned in vst-host/CMakeLists.txt) and takes a few minutes.
#
# -IfPossible : exit 0 with a notice instead of failing when the toolchain is
#               missing (the app then runs without VST support). A build that
#               starts and breaks still fails.
# -Clean      : wipe the build folder first (this downloads JUCE again).

param(
    [switch]$IfPossible,
    [switch]$Clean
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root 'vst-host'
$build = Join-Path $source 'build'

# No toolchain: a failure, or with -IfPossible a notice.
function Stop-Build([string]$message) {
    if ($IfPossible) {
        Write-Host "VST host not built: $message" -ForegroundColor Yellow
        exit 0
    }
    Write-Host $message -ForegroundColor Red
    exit 1
}

# The toolchain is there and the build broke: always a failure (an older
# host left in the build folder must not ship in its place).
function Stop-Failed([string]$message) {
    Write-Host $message -ForegroundColor Red
    exit 1
}

# --- the MSVC toolchain -------------------------------------------------------
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (-not (Test-Path $vswhere)) {
    Stop-Build 'Visual Studio (or the Build Tools) with the C++ workload is not installed.'
}
$vs = & $vswhere -latest -products '*' `
    -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath |
    Select-Object -First 1
if (-not $vs) {
    Stop-Build 'No Visual Studio install has the C++ build tools ("Desktop development with C++").'
}
$vcvars = Join-Path $vs 'VC\Auxiliary\Build\vcvars64.bat'
if (-not (Test-Path $vcvars)) { Stop-Build "vcvars64.bat not found under $vs." }

# Take the compiler's environment (PATH, INCLUDE, LIB ...) from vcvars64.
$environment = & cmd.exe /d /c "`"$vcvars`" >nul 2>&1 && set"
if ($LASTEXITCODE -ne 0) { Stop-Build 'vcvars64.bat failed.' }
foreach ($line in $environment) {
    $at = $line.IndexOf('=')
    if ($at -gt 0) {
        [Environment]::SetEnvironmentVariable($line.Substring(0, $at), $line.Substring($at + 1), 'Process')
    }
}

function Find-Tool([string]$name, [string]$bundled) {
    $onPath = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($onPath) { return $onPath.Source }
    $inVs = Join-Path $vs $bundled
    if (Test-Path $inVs) { return $inVs }
    return $null
}
$cmake = Find-Tool 'cmake.exe' 'Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe'
$ninja = Find-Tool 'ninja.exe' 'Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja\ninja.exe'
if (-not $cmake) { Stop-Build 'CMake not found (install it, or the Visual Studio "C++ CMake tools").' }
if (-not $ninja) { Stop-Build 'Ninja not found (install it, or the Visual Studio "C++ CMake tools").' }

# --- configure + build ----------------------------------------------------------
if ($Clean -and (Test-Path $build)) { Remove-Item -Recurse -Force $build }

& $cmake -S $source -B $build -G Ninja "-DCMAKE_MAKE_PROGRAM=$ninja" `
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_COMPILER=cl -DCMAKE_CXX_COMPILER=cl
if ($LASTEXITCODE -ne 0) { Stop-Failed 'CMake could not configure the VST host - see the output above.' }

& $cmake --build $build --config Release
if ($LASTEXITCODE -ne 0) { Stop-Failed 'The VST host failed to build - see the output above.' }

$exe = Join-Path $build 'refthing-vst-host.exe'
if (-not (Test-Path $exe)) { Stop-Failed "The build finished but $exe is missing." }
# The licences the program is distributed under are written when it links
# (vst-host/notices.cmake). It never ships without them: a build folder from
# before that step existed has to be made again.
$licences = Join-Path $build 'refthing-vst-host.LICENSES.txt'
if (-not (Test-Path $licences)) {
    Stop-Failed "The build finished but $licences is missing - build again with -Clean."
}
Write-Host "VST host: $exe" -ForegroundColor DarkGray
