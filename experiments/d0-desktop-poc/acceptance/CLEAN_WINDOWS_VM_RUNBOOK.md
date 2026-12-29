# Clean Windows 11 x64 VM/Sandbox verification runbook

## Status on the authoring host (read-only availability check)

Checked without changing optional features, services or rebooting:

- `Get-ComputerInfo`: `WindowsProductName: Windows 10 Home`, `WindowsEditionId:
Core`, `WindowsVersion: 2009`, `DisplayVersion: 26H2`, `OsBuildNumber: 26300`
  (UBR 10253), x64. The registry product-name string is the legacy value; the
  edition is **Home**, not Pro/Enterprise/Education. This is the owner's normal
  host, not a clean VM.
- Current shell is **not elevated**; `Get-WindowsOptionalFeature -Online
-FeatureName Containers-DisposableClientVM` failed with the Windows error
  "requires elevation". No system feature was enabled or queried through
  elevation.
- `WindowsSandbox.exe` is not present; no configured Windows Sandbox session
  available. Hyper-V VM management service `vmms` is absent; `vmcompute` is
  stopped/manual; no `VBoxManage.exe`, `vmrun.exe` or `qemu-system-x86_64.exe`.
- `where node` finds the host Node.js (expected on this dev host); no Docker or
  PostgreSQL commands were found (`docker`, `psql` absent).
- WSL executables exist on the host, but WSL is a different environment and is
  not a clean Windows 11 VM/Sandbox. It was not started or enabled.
- No clean Windows 11 x64 VM image or Windows Sandbox session is available to
  QwenWork. Enabling Sandbox/Hyper-V or rebooting requires separate owner
  consent and was not attempted.

**Result: clean Windows 11 VM/Sandbox criterion = BLOCKED / NOT VERIFIED.**
Hosted `windows-latest` (Windows Server 2025) results do not replace it.

## Owner runbook (when a clean Windows 11 x64 VM/Sandbox is available)

1. Start from a clean Windows 11 x64 VM/Sandbox session without Node.js,
   PostgreSQL, Docker or preinstalled app data. Record the environment:

   ```powershell
   Get-ComputerInfo -Property WindowsProductName,WindowsEditionId,DisplayVersion,OsBuildNumber,OsArchitecture | Format-List
   where.exe node 2>$null; if ($LASTEXITCODE -ne 0) { "node: NOT FOUND" }
   where.exe docker 2>$null; if ($LASTEXITCODE -ne 0) { "docker: NOT FOUND" }
   where.exe psql 2>$null; if ($LASTEXITCODE -ne 0) { "psql: NOT FOUND" }
   Get-Service -Name '*postgres*','com.docker.service','vmcompute' -ErrorAction SilentlyContinue | Select Name,Status,StartType
   Get-ChildItem 'C:\Program Files (x86)\Microsoft\EdgeWebView\Application' -Directory -ErrorAction SilentlyContinue | Select -ExpandProperty Name
   ```

2. Copy `StalcraftCompanion-setup.exe` from D0b CI artifact
   `d0b-windows-artifacts` (run #16 artifact id `18185265007`, N=0.1.0; or the
   release artifact selected by the owner) into the clean VM. Verify:

   ```powershell
   Get-FileHash .\StalcraftCompanion-setup.exe -Algorithm SHA256
   # Expected for code 85a8b5b: 0be9e531ad6f134a22bafc87146402c9ea43fcb201fc97296c760fc0eeab2319 (31,441,670 bytes)
   ```

3. Install silently and verify the installed tree:

   ```powershell
   .\StalcraftCompanion-setup.exe /S
   Start-Sleep -Seconds 5
   $dir = Join-Path $env:LOCALAPPDATA 'Stalcraft Companion'
   Get-ChildItem $dir -Recurse -File | Select FullName,Length | Format-Table -AutoSize
   where.exe node 2>$null; if ($LASTEXITCODE -ne 0) { "system node still NOT FOUND (expected)" }
   ```

4. Launch with a clean PATH and run health RPC:

   ```powershell
   $exe = Get-ChildItem "$env:LOCALAPPDATA\Stalcraft Companion\*.exe" | Where-Object { $_.Name -notlike 'uninstall*' } | Select -First 1 -ExpandProperty FullName
   $oldPath = $env:PATH; $env:PATH = 'C:\Windows\System32;C:\Windows'
   & $exe --headless rpc health '{}'
   $env:PATH = $oldPath
   ```

   Record `appVersion`, `node`, `execPath` (must point to
   `%LOCALAPPDATA%\Stalcraft Companion\resources\node\node.exe`), `storageDir`
   (`%LOCALAPPDATA%\StalcraftCompanion`).

5. Create and publish a test guide through the installed app, close the
   process, restart, and verify the guide persisted (use the RPC commands from
   `scripts/d0b-installer-e2e.mjs` or the equivalent manual calls).
6. Disable/rename or uninstall the WebView2 runtime if the clean image lacks
   it, and observe whether the embedded bootstrapper installs it; record the
   exact result. Never install WebView2 in advance for this check.
7. Uninstall silently (`uninstall.exe /S`), verify `%LOCALAPPDATA%\StalcraftCompanion`
   (`user.db`, `backups`, `logs`, `media`, `content`) remains; reinstall and
   verify the guide is still available.
8. Save the full PowerShell transcript (`Start-Transcript`), OS/build details,
   installer SHA-256 and command outputs as an acceptance artifact and attach it
   to PR #53. Do not mark the criterion PASS without this clean-session evidence.
