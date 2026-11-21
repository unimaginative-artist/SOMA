param(
    [ValidateSet("Install", "Uninstall", "Status", "RunNow")]
    [string]$Action = "Status"
)

$TaskName = "SOMA_Quant_RSI_Sentinel"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = (Resolve-Path "$ScriptDir\..").Path
$NodePath = "C:\Program Files\nodejs\node.exe"
$SentinelScript = "$RepoRoot\scripts\start_quant_sentinel.mjs"

Write-Host "==================================================================" -ForegroundColor Cyan
Write-Host " SOMA 24/7 QUANT SENTINEL TASK MANAGER (Windows schtasks)" -ForegroundColor Cyan
Write-Host " Task Name:   $TaskName" -ForegroundColor Yellow
Write-Host " Working Dir: $RepoRoot" -ForegroundColor Yellow
Write-Host " Node Target: $NodePath" -ForegroundColor Yellow
Write-Host "==================================================================" -ForegroundColor Cyan

if ($Action -eq "Install") {
    $CmdRunner = "$RepoRoot\scripts\run_quant_sentinel_once.cmd"
    
    # Create task running hourly (/sc HOURLY /mo 1) at minute 02
    & schtasks.exe /create /tn $TaskName /tr "`"$CmdRunner`"" /sc HOURLY /mo 1 /st 00:02 /f

    Write-Host "`n[*] Verifying task status:" -ForegroundColor Cyan
    & schtasks.exe /query /tn $TaskName /fo LIST
}
elseif ($Action -eq "Uninstall") {
    Write-Host "`n[*] Deleting Windows Task '$TaskName'..." -ForegroundColor Yellow
    schtasks /delete /tn "$TaskName" /f
    Write-Host "[✓] Task '$TaskName' deleted." -ForegroundColor Green
}
elseif ($Action -eq "RunNow") {
    Write-Host "`n[*] Triggering Windows Task '$TaskName' on-demand..." -ForegroundColor Green
    schtasks /run /tn "$TaskName"
    Start-Sleep -Seconds 3
    schtasks /query /tn "$TaskName" /fo LIST
    Write-Host "[✓] Research task triggered. Inspect data/trading/quant-research-latest.json for historical dry-run results (no orders)." -ForegroundColor Green
}
elseif ($Action -eq "Status") {
    Write-Host "`n[*] Inspecting Task '$TaskName' Status:" -ForegroundColor Cyan
    $res = schtasks /query /tn "$TaskName" /fo LIST 2>&1
    if ($res -match "ERROR") {
        Write-Host "[i] Task '$TaskName' is NOT currently installed." -ForegroundColor Yellow
        Write-Host "    To install: .\scripts\setup_quant_sentinel_task.ps1 -Action Install" -ForegroundColor Cyan
    } else {
        $res | Out-String | Write-Host -ForegroundColor Green
    }
}
