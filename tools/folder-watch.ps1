<#
Reports when a listed file on this PC is read, using Windows' own file auditing,
which also says which program and user did it.

  -Install -Config <file>   (PowerShell as administrator) sets it up
  -Uninstall                (as administrator) removes all of it
  -Report                   what the scheduled task runs; not for hand use
  -EventsFile <xml>         with -Report: read events from a file (for testing)

The config is JSON, kept out of the repo:
  { "report_url": "https://host/lockdown.php", "report_secret": "...",
    "ignore": ["MsMpEng.exe", "SearchIndexer.exe", "SearchProtocolHost.exe", "OneDrive.exe"],
    "learn_until": "2027-01-01",
    "files": [ { "id": "p1", "path": "C:\\..." } ] }

Installing copies this script and the config to C:\Program Files\FolderWatch,
readable by administrators only, because the task runs as SYSTEM: it must never
run a script, or trust a config, that an ordinary program could rewrite.
It turns on success auditing for the "File System" category and adds an audit
rule to the listed files only, so nothing else is logged.
#>
param([switch]$Install, [switch]$Uninstall, [switch]$Report, [string]$Config, [string]$EventsFile, [string]$Folder = "$env:ProgramFiles\FolderWatch")
$ErrorActionPreference = 'Stop'
$TaskName = 'FolderWatch'
$FileSystemAudit = '{0CCE921D-69AE-11D9-BED3-505054503030}'   # same in every language of Windows
$CfgPath = Join-Path $Folder 'config.json'
$LogPath = Join-Path $Folder 'folder-watch.log'
$SeenPath = Join-Path $Folder 'last-record.txt'

function Write-Line($text) { Add-Content -Path $LogPath -Value ("{0} {1}" -f (Get-Date -Format s), $text) -Encoding UTF8 }
function Assert-Admin {
    $me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run this in PowerShell opened as administrator.' }
}
function New-AuditRule {
    $everyone = New-Object Security.Principal.SecurityIdentifier('S-1-1-0')
    New-Object Security.AccessControl.FileSystemAuditRule($everyone, 'ReadData', 'None', 'None', 'Success')
}

if ($Install) {
    Assert-Admin
    $cfg = Get-Content -Raw -Encoding UTF8 -Path $Config | ConvertFrom-Json
    foreach ($f in $cfg.files) { if (-not (Test-Path -LiteralPath $f.path -PathType Leaf)) { throw "File $($f.id) is not where the config says." } }
    New-Item -ItemType Directory -Force -Path $Folder | Out-Null
    & icacls.exe $Folder /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not restrict the install folder.' }
    Copy-Item -Force -LiteralPath $PSCommandPath -Destination (Join-Path $Folder 'folder-watch.ps1')
    Copy-Item -Force -LiteralPath $Config -Destination $CfgPath
    & auditpol.exe /set /subcategory:$FileSystemAudit /success:enable | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'auditpol failed.' }
    foreach ($f in $cfg.files) {
        $acl = Get-Acl -Audit -LiteralPath $f.path
        $acl.AddAuditRule((New-AuditRule)); Set-Acl -LiteralPath $f.path -AclObject $acl
    }
    $query = '<QueryList><Query Id="0" Path="Security"><Select Path="Security">*[System[(EventID=4663)]]</Select></Query></QueryList>'
    $class = Get-CimClass -Namespace Root/Microsoft/Windows/TaskScheduler -ClassName MSFT_TaskEventTrigger
    $trigger = New-CimInstance -CimClass $class -ClientOnly -Property @{ Enabled = $true; Subscription = $query }
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Folder\folder-watch.ps1`" -Report"
    $set = New-ScheduledTaskSettingsSet -MultipleInstances Queue -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
    Register-ScheduledTask -Force -TaskName $TaskName -Trigger $trigger -Action $action -Settings $set -User 'SYSTEM' -RunLevel Highest | Out-Null
    Write-Line 'installed'
    "Installed: $(@($cfg.files).Count) files watched. Read one of them to test; the log is $LogPath"
    return
}

if ($Uninstall) {
    Assert-Admin
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    if (Test-Path $CfgPath) {
        foreach ($f in (Get-Content -Raw -Encoding UTF8 $CfgPath | ConvertFrom-Json).files) {
            if (Test-Path -LiteralPath $f.path) {
                $acl = Get-Acl -Audit -LiteralPath $f.path
                $acl.RemoveAuditRuleSpecific((New-AuditRule)); Set-Acl -LiteralPath $f.path -AclObject $acl
            }
        }
    }
    "Removed the task and the audit rules. $Folder is left for you to delete. To turn the audit category off too: auditpol /set /subcategory:$FileSystemAudit /success:disable"
    return
}

if (-not $Report) { Get-Help $PSCommandPath; return }

$cfg = Get-Content -Raw -Encoding UTF8 -Path $CfgPath | ConvertFrom-Json
$last = [long]0
if (Test-Path $SeenPath) { $last = [long](Get-Content $SeenPath | Select-Object -First 1) }
if ($EventsFile) { $xmls = @(([xml](Get-Content -Raw -Encoding UTF8 $EventsFile)).Events.Event) }
else {
    $found = Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4663; StartTime = (Get-Date).AddMinutes(-10) } -ErrorAction SilentlyContinue
    $xmls = @($found | ForEach-Object { ([xml]$_.ToXml()).Event })
}
$max = $last
$hits = @{}
foreach ($e in $xmls) {
    $rec = [long]$e.System.EventRecordID
    if ($rec -le $last) { continue }
    if ($rec -gt $max) { $max = $rec }
    $d = @{}
    foreach ($x in $e.EventData.Data) { $d[$x.Name] = $x.'#text' }
    $file = $cfg.files | Where-Object { $_.path -eq $d['ObjectName'] } | Select-Object -First 1
    if (-not $file) { continue }
    $exe = Split-Path -Leaf ([string]$d['ProcessName'])
    if (@($cfg.ignore) -contains $exe) { Write-Line "$($file.id) ignored: $exe"; continue }
    if (-not $hits.ContainsKey($file.id)) { $hits[$file.id] = "read by $exe as $($d['SubjectUserName'])" }
}
Set-Content -Path $SeenPath -Value $max -Encoding ASCII
if ($hits.Count -eq 0) { return }
$learning = $cfg.learn_until -and ((Get-Date -Format 'yyyy-MM-dd') -le $cfg.learn_until)
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
foreach ($id in $hits.Keys) {
    Write-Line "$id $($hits[$id])"
    if ($learning) { Write-Line "$id learning: not reported"; continue }
    $body = @{ id = $id; detail = $hits[$id] } | ConvertTo-Json -Compress
    $sent = $false
    foreach ($wait in 0, 5, 20, 60) {
        Start-Sleep -Seconds $wait
        try { Invoke-RestMethod -Method Post -Uri "$($cfg.report_url)?action=report" -Headers @{ 'X-Lockdown-Secret' = $cfg.report_secret } -ContentType 'application/json' -Body $body -TimeoutSec 15 | Out-Null; $sent = $true; break }
        catch { Write-Line "$id not delivered: $($_.Exception.Message)" }
        if ($EventsFile) { break }
    }
    if ($sent) { Write-Line "$id reported" }
}
