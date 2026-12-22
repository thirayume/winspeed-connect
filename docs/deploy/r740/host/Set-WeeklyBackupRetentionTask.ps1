<# Owner approved (18 December 2026): daily 21:00 backup (PROD+CO2 only),
   daily 21:00 cleanup keeping latest 7 days of dbwins_worldfert9 and
   dbwins_worldfert2 plus removing finished predeploy temp and legacy _uat recovery files.
   Installs/updates \SaleApp\SaleApp Backup Retention; never modifies AUTO Backup SQL2008.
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
if(-not$Apply){'PLAN_VALID daily backup unchanged; daily 21:00 cleanup, wait for current verified cycle, keep latest 7d prod/co2 + delete finished predeploy/uat recovery';exit 0}
$before=Export-ScheduledTask -TaskName 'AUTO Backup SQL2008' -TaskPath '\'
$recoveryDir=Join-Path 'D:\SaleApp\tools' ('retention-task-recovery-'+(Get-Date -Format yyyyMMdd-HHmmss))
New-Item -ItemType Directory -Path $recoveryDir|Out-Null
$dirAcl=New-Object Security.AccessControl.DirectorySecurity;$dirAcl.SetAccessRuleProtection($true,$false)
foreach($sid in @('S-1-5-18','S-1-5-32-544')){$dirAcl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($sid)),'FullControl','ContainerInherit,ObjectInherit','None','Allow')))}
Set-Acl -LiteralPath $recoveryDir -AclObject $dirAcl
$existingTask=Get-ScheduledTask -TaskName $name -TaskPath $taskPath -ErrorAction SilentlyContinue
if($existingTask){Export-ScheduledTask -TaskName $name -TaskPath $taskPath|Set-Content -LiteralPath (Join-Path $recoveryDir 'task.xml')}
if(Test-Path -LiteralPath $target){Copy-Item -LiteralPath $target -Destination (Join-Path $recoveryDir 'Invoke-WeeklyBackupRetention.ps1')}
$logDir='D:\SaleApp\backup-retention-logs'
if(-not(Test-Path -LiteralPath $logDir)){New-Item -ItemType Directory -Path $logDir|Out-Null}
Set-Acl -LiteralPath $logDir -AclObject $dirAcl
try{
 Copy-Item -LiteralPath $source -Destination $target -Force
 $fileAcl=New-Object Security.AccessControl.FileSecurity;$fileAcl.SetAccessRuleProtection($true,$false)
 foreach($sid in @('S-1-5-18','S-1-5-32-544')){$fileAcl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($sid)),'FullControl','Allow')))}
 Set-Acl -LiteralPath $target -AclObject $fileAcl
 $action=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File D:\SaleApp\tools\Invoke-WeeklyBackupRetention.ps1 -Apply -WaitForCurrentBackup'
 $principal=New-ScheduledTaskPrincipal -UserId $nightly.Principal.UserId -LogonType S4U -RunLevel Highest
 $trigger=New-ScheduledTaskTrigger -Daily -At '21:00'
 $settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 3) -MultipleInstances IgnoreNew -Hidden
 Register-ScheduledTask -TaskName $name -TaskPath $taskPath -Action $action -Principal $principal -Trigger $trigger -Settings $settings -Force|Out-Null
 $actual=Get-ScheduledTask -TaskName $name -TaskPath $taskPath
 $xml=[xml](Export-ScheduledTask -TaskName $name -TaskPath $taskPath)
 if($actual.Actions.Count-ne1-or$actual.Triggers.Count-ne1-or$actual.Principal.LogonType-ne'S4U'-or$actual.Principal.RunLevel-ne'Highest'){throw 'RETENTION_TASK_POSTCHECK_FAILED'}
 $interval=$xml.SelectSingleNode('//*[local-name()="CalendarTrigger"]/*[local-name()="ScheduleByDay"]/*[local-name()="DaysInterval"]')
 if(-not$interval-or$interval.InnerText.Trim()-ne'1'){throw 'RETENTION_SCHEDULE_POSTCHECK_FAILED'}
 if((Export-ScheduledTask -TaskName 'AUTO Backup SQL2008' -TaskPath '\')-cne$before){throw 'DAILY_BACKUP_TASK_CHANGED_UNEXPECTEDLY'}
 $info=$actual|Get-ScheduledTaskInfo
 [ordered]@{installed=$true;runnerSha256=$hash;policy='daily21-cleanup-keep7d-prod-co2-only';nextRun=$info.NextRunTime.ToString('o');dailyTaskUnchanged=$true;deletionTriggered=$false;rollback=$recoveryDir}|ConvertTo-Json
}catch{
 if(Test-Path -LiteralPath (Join-Path $recoveryDir 'task.xml')){Register-ScheduledTask -TaskName $name -TaskPath $taskPath -Xml ([IO.File]::ReadAllText((Join-Path $recoveryDir 'task.xml'))) -Force|Out-Null}
 if(Test-Path -LiteralPath (Join-Path $recoveryDir 'Invoke-WeeklyBackupRetention.ps1')){Copy-Item -LiteralPath (Join-Path $recoveryDir 'Invoke-WeeklyBackupRetention.ps1') -Destination $target -Force}
 throw
}