<# Owner approved daily backup, Friday cleanup only, 15-day age threshold.
   Installs a separate task; never modifies AUTO Backup SQL2008 or app deploys.
   Exact script must first pass a no-delete rehearsal under S4U in session 0. #>
[CmdletBinding()]
param([switch]$Apply,[Parameter(Mandatory=$true)][string]$RehearsalManifest)
$ErrorActionPreference='Stop'
if($env:COMPUTERNAME-cne'R740-SRV'){throw 'RETENTION_INSTALL_HOST_REJECTED'}
$name='SaleApp Backup Retention';$taskPath='\SaleApp\'
$source=Join-Path $PSScriptRoot 'Invoke-WeeklyBackupRetention.ps1'
$target='D:\SaleApp\tools\Invoke-WeeklyBackupRetention.ps1'
$proof=Get-Content -LiteralPath $RehearsalManifest -Raw|ConvertFrom-Json
$hash=(Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
if(-not$proof.success-or$proof.apply-or$proof.sessionId-ne0-or$proof.runnerSha256-cne$hash-or@($proof.deleted).Count-ne0){throw 'EXACT_UNATTENDED_PLAN_REQUIRED'}
$nightly=Get-ScheduledTask -TaskName 'AUTO Backup SQL2008' -TaskPath '\'
$account=New-Object Security.Principal.NTAccount($nightly.Principal.UserId)
$tested=New-Object Security.Principal.NTAccount($proof.identity)
if($account.Translate([Security.Principal.SecurityIdentifier]).Value-cne$tested.Translate([Security.Principal.SecurityIdentifier]).Value){throw 'REHEARSAL_IDENTITY_MISMATCH'}
if(Get-ScheduledTask -TaskName $name -TaskPath $taskPath -ErrorAction SilentlyContinue){throw 'EXISTING_RETENTION_TASK_NOT_OVERWRITTEN'}
if(Test-Path -LiteralPath $target){throw 'EXISTING_RETENTION_SCRIPT_NOT_OVERWRITTEN'}
if(-not$Apply){'PLAN_VALID daily backup unchanged; separate Friday 21:00 cleanup, wait for current verified cycle, delete only >15d eligible backups';exit 0}
$before=Export-ScheduledTask -TaskName 'AUTO Backup SQL2008' -TaskPath '\'
Copy-Item -LiteralPath $source -Destination $target
$fileAcl=New-Object Security.AccessControl.FileSecurity;$fileAcl.SetAccessRuleProtection($true,$false)
foreach($sid in @('S-1-5-18','S-1-5-32-544')){$fileAcl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($sid)),'FullControl','Allow')))}
Set-Acl -LiteralPath $target -AclObject $fileAcl
$logDir='D:\SaleApp\backup-retention-logs';$dirAcl=New-Object Security.AccessControl.DirectorySecurity;$dirAcl.SetAccessRuleProtection($true,$false)
foreach($sid in @('S-1-5-18','S-1-5-32-544')){$dirAcl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($sid)),'FullControl','ContainerInherit,ObjectInherit','None','Allow')))}
Set-Acl -LiteralPath $logDir -AclObject $dirAcl
$action=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File D:\SaleApp\tools\Invoke-WeeklyBackupRetention.ps1 -Apply -WaitForCurrentBackup'
$principal=New-ScheduledTaskPrincipal -UserId $nightly.Principal.UserId -LogonType S4U -RunLevel Highest
$trigger=New-ScheduledTaskTrigger -Weekly -DaysOfWeek Friday -At '21:00'
$settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 3) -MultipleInstances IgnoreNew -Hidden
Register-ScheduledTask -TaskName $name -TaskPath $taskPath -Action $action -Principal $principal -Trigger $trigger -Settings $settings|Out-Null
$actual=Get-ScheduledTask -TaskName $name -TaskPath $taskPath
$xml=[xml](Export-ScheduledTask -TaskName $name -TaskPath $taskPath)
if($actual.Actions.Count-ne1-or$actual.Triggers.Count-ne1-or$actual.Principal.LogonType-ne'S4U'-or$actual.Principal.RunLevel-ne'Highest'){throw 'RETENTION_TASK_POSTCHECK_FAILED'}
# Empty Friday XML elements are strings; inspect presence, not string truthiness.
if(-not$xml.SelectSingleNode('//*[local-name()="CalendarTrigger"]/*[local-name()="ScheduleByWeek"]/*[local-name()="DaysOfWeek"]/*[local-name()="Friday"]')){throw 'RETENTION_SCHEDULE_POSTCHECK_FAILED'}
if((Export-ScheduledTask -TaskName 'AUTO Backup SQL2008' -TaskPath '\')-cne$before){throw 'DAILY_BACKUP_TASK_CHANGED_UNEXPECTEDLY'}
$info=$actual|Get-ScheduledTaskInfo
[ordered]@{installed=$true;runnerSha256=$hash;policy='daily21-friday21-cleanup-older-than15d';nextRun=$info.NextRunTime.ToString('o');dailyTaskUnchanged=$true;deletionTriggered=$false}|ConvertTo-Json
