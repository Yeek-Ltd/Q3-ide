# Watch mode: recompile TypeScript on save
# Usage: powershell -ExecutionPolicy ByPass -File .\dev\dev_watch.ps1
#
# Note: dev/apply_q3agent.sh copies q3agent_src/ into vscode/src/ (real files, not junctions).
# Re-run `bash dev/apply_q3agent.sh` after editing q3agent_src/, or sync changes back to q3agent_src/.
# After recompile, relaunch: cd vscode && .\scripts\code.bat

$env:Path = "C:\Program Files\Git\bin;" + $env:Path

Write-Host "[dev-watch] Starting gulp compile-watch-build in vscode/..."
Write-Host "[dev-watch] Note: q3agent_src/ is copied into vscode/src/ by dev/apply_q3agent.sh"
Write-Host "[dev-watch] After recompile, relaunch: cd vscode && .\scripts\code.bat"
Write-Host ""

Push-Location vscode
npx gulp compile-watch-build
Pop-Location
