# Windows app-local VC runtime

The x64 package runs Neovim and CodeLLDB without installing a machine-wide
runtime. The electron-builder afterPack hook works on the staged application
only. Development with pnpm dev still uses the host runtime.

The pinned CodeLLDB 1.12.3 VSIX contains the same four files as the signed
Visual Studio 2026 Build Tools VC/Redist/MSVC/14.51.36231/x64/Microsoft.VC145.CRT
redistributables. The hook checks their SHA-256 hashes before copying them.
No runner-specific Visual Studio version or separate download is needed.

## Release maintenance

- Confirm the distributor has applicable [Microsoft redistribution rights](https://learn.microsoft.com/en-us/visualstudio/releases/2026/redistribution).
  Keep the DLLs unmodified and include the Microsoft notice with the app.
- Check for runtime security updates before releases and when updating
  Neovim or CodeLLDB. Windows Update does not service app-local copies.
  Ship a Nido update for runtime fixes. If the VSIX falls behind, source
  the full matching set from a licensed Redist installation instead.
- Compare each file against the official x64 release CRT using Get-FileHash
  and Get-AuthenticodeSignature. Check the file version meets the toolset
  requirements of all consumers. Update the hashes in scripts/after-pack.cjs,
  the notice and this record together. Never approve a new hash solely from
  a downloaded VSIX.
- Run pnpm build:unpack and then ./scripts/verify-vc-runtime.ps1 dist/win-unpacked
  with LLVM installed. The check covers regular and delay imports for known
  process hosts. Runtime-selected libraries still need smoke tests.
- On a clean Windows 10/11 x64 VM without VC Redist, test an offline standard-user
  install, workspace editing, syntax parsing, terminal, debugger and upgrade
  from the previous release. Check loaded DLL paths point inside the app.
