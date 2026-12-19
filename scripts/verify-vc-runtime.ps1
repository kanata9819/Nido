param([Parameter(Mandatory)][string]$AppDir)
$ErrorActionPreference = 'Stop'
$app = (Resolve-Path -LiteralPath $AppDir).Path
$required = Get-Content -Raw -LiteralPath "$PSScriptRoot/../src/main/platform/vcRuntimeImports.json" | ConvertFrom-Json
$runtime = '(?:vcruntime|msvcp|concrt|vcomp|mfc|vccorlib)\d[\w-]*\.dll'
$llvm = (Get-Command llvm-readobj.exe -ErrorAction SilentlyContinue).Source
if (!$llvm) { $llvm = "$env:ProgramFiles\LLVM\bin\llvm-readobj.exe" }

# Inspect the packaged files independently of System32 and the runner's PATH.
$files = Get-ChildItem -LiteralPath $app -Recurse -File | Where-Object Extension -In '.exe','.dll','.node','.pyd'
$imports = foreach ($file in $files) {
    if ($file.Name -match "^$runtime$") { throw "Unexpected bundled VC runtime: $file" }
    # --coff-imports includes both Import and DelayImport entries.
    $entries = & $llvm --coff-imports $file.FullName
    if ($LASTEXITCODE -ne 0) { throw "Cannot inspect $file" }
    foreach ($line in $entries) {
        if ($line -match "^\s*Name: ($runtime)\s*$") { $Matches[1] }
    }
}
if (!$imports) { throw 'No VC runtime imports detected. Check LLVM output.' }
$difference = Compare-Object $required ($imports | Sort-Object -Unique)
if ($difference) { throw "Update vcRuntimeImports.json to match packaged imports: $($difference.InputObject)" }
Write-Output "Verified $($imports.Count) system VC runtime imports in $($files.Count) packaged binaries."
