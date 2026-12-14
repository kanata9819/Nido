param([Parameter(Mandatory)][string]$AppDir)
$ErrorActionPreference = 'Stop'
$app = (Resolve-Path -LiteralPath $AppDir).Path
$extension = "$app\resources\debug\codelldb\extension"
$source = "$extension\lldb\bin"
$llvm = (Get-Command llvm-readobj.exe -ErrorAction SilentlyContinue).Source
if (!$llvm) { $llvm = "$env:ProgramFiles\LLVM\bin\llvm-readobj.exe" }

foreach ($dll in Get-ChildItem -LiteralPath $source -Filter '*140*.dll') {
    $signature = Get-AuthenticodeSignature -LiteralPath $dll.FullName
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|, )O=Microsoft Corporation(,|$)') {
        throw "Invalid Microsoft signature on $dll"
    }
}

# Inspect the packaged files independently of System32 and the runner's PATH.
$files = Get-ChildItem -LiteralPath $app -Recurse -File | Where-Object Extension -In '.exe','.dll','.node','.pyd'
$imports = 0
foreach ($file in $files) {
    $hosts = @($file.DirectoryName)
    if ($file.DirectoryName -eq "$app\resources\nvim-win64\lib\nvim\parser") {
        $hosts = @("$app\resources\nvim-win64\bin")
    } elseif ($file.DirectoryName -eq "$extension\lldb\DLLs" -or $file.Name -eq 'liblldb.dll') {
        $hosts = @($source, "$extension\adapter")
    }
    # --coff-imports includes both Import and DelayImport entries.
    $entries = & $llvm --coff-imports $file.FullName
    if ($LASTEXITCODE -ne 0) { throw "Cannot inspect $file" }
    foreach ($line in $entries) {
        if ($line -notmatch '^\s*Name: ((?:vcruntime|msvcp|concrt|vcomp|mfc|vccorlib)\d[\w-]*\.dll)\s*$') { continue }
        $name = $Matches[1]
        $imports++
        foreach ($directory in $hosts) {
            if (!(Test-Path -LiteralPath "$directory\$name" -PathType Leaf)) {
                throw "$file needs $name in $directory"
            }
        }
    }
}
if (!$imports) { throw 'No VC runtime imports detected. Check LLVM output.' }
Write-Output "Verified $imports VC runtime imports in $($files.Count) packaged binaries."
