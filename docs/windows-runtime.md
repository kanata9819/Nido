# Windows x64 runtime

The Windows package uses the system Visual C++ v14 runtime for Neovim and
CodeLLDB. The builder excludes the runtime DLLs in the upstream CodeLLDB
archive. Keep the development copy intact.

Before restoring workspaces, packaged Nido checks System32 for the DLLs in
`src/main/platform/vcRuntimeImports.json`. If any are missing, the user can
open [Microsoft's download page](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist)
or quit. Install or repair the x64 package and reopen Nido. Nido does not
download or run the installer. The check detects missing files only.

After updating native dependencies, run `pnpm build:unpack` and
`./scripts/verify-vc-runtime.ps1 dist/win-unpacked` with LLVM installed.
The check rejects bundled runtimes and compares direct and delay imports
with the startup list. Test a clean Windows VM and an upgrade from v0.13.0,
including cancellation, installation, workspace restoration and debugging.
