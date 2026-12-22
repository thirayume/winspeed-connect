$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '..\Invoke-WeeklyBackupRetention.ps1') -LibraryOnly
$fixture=Join-Path ([IO.Path]::GetTempPath()) ('SaleAppRetention-'+[Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $fixture|Out-Null
$script:backupRoot=Join-Path $fixture 'backups';New-Item -ItemType Directory -Path $backupRoot|Out-Null
$script:auditPath=Join-Path $fixture 'audit.json';$script:audit=[ordered]@{deleted=@()}
$count=0
function Assert($Value,[string]$Label){if(-not$Value){throw ('FAILED_'+$Label)};$script:count++}
function Reject([scriptblock]$Action,[string]$Label){$rejected=$false;try{&$Action|Out-Null}catch{$rejected=$true};Assert $rejected $Label}
function New-Candidate([string]$Name,[DateTime]$When,[string]$Kind='verified-manifest'){
 $file=Join-Path $backupRoot $Name;[IO.File]::WriteAllText($file,'synthetic backup safety fixture')
 (Get-Item -LiteralPath $file).LastWriteTime=$When;$item=Get-Item -LiteralPath $file
 return [ordered]@{file=$file;kind=$Kind;bytes=$item.Length;lastWriteTicks=$item.LastWriteTimeUtc.Ticks;sha256=(Get-FileHash -LiteralPath $file).Hash}
}
try{
 $now=Get-Date
 Assert ((Get-NightlyBackupKind 'dbwins_worldfert9_20261103_210002.BAK').database-eq'dbwins_worldfert9') 'legacy_main'
 Assert ((Get-NightlyBackupKind 'dbwins_worldfert2_20261103_210002.bak').kind-eq'legacy-nightly') 'legacy_secondary'
 Assert ((Get-NightlyBackupKind 'dbwins_worldfert9_verified-20261218-210002-406de5ec_full.bak').kind-eq'verified-manifest') 'verified_prod'
 Assert ((Get-NightlyBackupKind 'dbwins_worldfert2_verified-20261218-210002-406de5ec_full.bak').database-eq'dbwins_worldfert2') 'verified_co2'
 Assert ((Get-NightlyBackupKind 'dbwins_worldfert9_predeploy_20261218-200522.bak').kind-eq'predeploy-temp') 'predeploy_prod'
 Assert ((Get-NightlyBackupKind 'dbwins_worldfert2_predeploy_20261218-200537.bak').database-eq'dbwins_worldfert2') 'predeploy_co2'
 Assert ((Get-NightlyBackupKind 'dbwins_worldfert9_uat_verified-20261124-212707-e0273dc4_recovery.bak').kind-eq'uat-recovery') 'uat_recovery'
 Assert ($null-eq(Get-NightlyBackupKind 'dbwins_worldfert9_20260230_210002.BAK')) 'invalid_calendar'
 Assert ($null-eq(Get-NightlyBackupKind 'dbwins_worldfert9_predeploy_20260230-200522.bak')) 'invalid_predeploy_calendar'
 Assert ($null-eq(Get-NightlyBackupKind 'fz8_before_native202_header.bak')) 'manual_rehearsal_preserved'
 Assert ($null-eq(Get-NightlyBackupKind 'dbwins_worldfert2_usage-20261124-220746_after.bak')) 'metadata_repair_backup_preserved'
 Assert ($null-eq(Get-NightlyBackupKind 'unknown.bak')) 'unknown_preserved'
 Reject {Resolve-RetentionPath (Join-Path $backupRoot '..\outside.bak')} 'path_escape'
 Reject {Resolve-RetentionPath (Join-Path $backupRoot 'child\nested.bak')} 'nested_rejected'
 Reject {Resolve-RetentionPath (Join-Path $backupRoot 'file.bak.exe')} 'extension_rejected'

 $cutoff=Get-RetentionCutoff $now
 Assert ($cutoff-eq$now.Date.AddDays(-6)) 'seven_day_calendar_cutoff'
 $oldWhen=$now.Date.AddDays(-7).AddHours(21)
 $a=New-Candidate 'old-a.bak' $oldWhen;$b=New-Candidate 'old-b.bak' $oldWhen
 Assert ((Get-RetentionTotalBytes @($a,$b))-eq([long]$a.bytes+[long]$b.bytes)) 'powershell51_ordered_dictionary_total'
 Assert ((Get-RetentionTotalBytes @())-eq0) 'empty_plan_zero_bytes'
 Assert ((Get-RetentionSha256 $a.file)-ceq(Get-FileHash -LiteralPath $a.file -Algorithm SHA256).Hash) 'native_cng_standard_hash_parity'
 Assert ((Remove-ValidatedBackups @($a,$b) $now)-eq2) 'plan_validates_two'
 Assert ((Test-Path -LiteralPath $a.file)-and(Test-Path -LiteralPath $b.file)) 'plan_never_deletes'

 $bad=@{};foreach($key in $b.Keys){$bad[$key]=$b[$key]};$bad.sha256='f'*64
 Reject {Remove-ValidatedBackups @($a,$bad) $now -Apply} 'hash_mismatch_refused'
 Assert (Test-Path -LiteralPath $a.file) 'entire_set_prevalidated'
 $bad.file=Join-Path $fixture 'outside.bak'
 Reject {Remove-ValidatedBackups @($a,$bad) $now -Apply} 'forged_set_refused'
 Assert (Test-Path -LiteralPath $a.file) 'valid_sibling_preserved'

 $recent=New-Candidate 'recent.bak' $now.AddDays(-3)
 Reject {Remove-ValidatedBackups @($recent) $now -Apply} 'recent_file_preserved'
 $boundary=New-Candidate 'boundary.bak' $now.Date.AddDays(-6).AddHours(21)
 Reject {Remove-ValidatedBackups @($boundary) $now -Apply} 'day_6_at_2100_preserved'
 $changed=New-Candidate 'changed.bak' $oldWhen;Add-Content -LiteralPath $changed.file -Value 'changed'
 Reject {Remove-ValidatedBackups @($changed) $now -Apply} 'changed_file_preserved'

 $proofStart=$now.AddMinutes(-10)
 $activePredeploy=New-Candidate 'dbwins_worldfert9_predeploy_active.bak' $now.AddMinutes(-5) 'predeploy-temp'
 Reject {Remove-ValidatedBackups @($activePredeploy) $now -Apply -ProofStartedAt $proofStart} 'active_predeploy_preserved'
 $stalePredeploy=New-Candidate 'dbwins_worldfert9_predeploy_stale.bak' $now.AddMinutes(-60) 'predeploy-temp'
 $uatRec=New-Candidate 'dbwins_worldfert9_uat_verified-rec_recovery.bak' $now.AddMinutes(-5) 'uat-recovery'

 $deleted=Remove-ValidatedBackups @($a,$b,$stalePredeploy,$uatRec) $now -Apply -ProofStartedAt $proofStart
 Assert ($deleted-eq4-and-not(Test-Path -LiteralPath $a.file)-and-not(Test-Path -LiteralPath $b.file)-and-not(Test-Path -LiteralPath $stalePredeploy.file)-and-not(Test-Path -LiteralPath $uatRec.file)) 'only_explicit_eligible_files_deleted'
 Assert ((Test-Path -LiteralPath $recent.file)-and(Test-Path -LiteralPath $boundary.file)-and(Test-Path -LiteralPath $changed.file)-and(Test-Path -LiteralPath $activePredeploy.file)) 'other_files_preserved'
 'WEEKLY_RETENTION_TESTS_PASSED '+$count
}finally{
 $resolved=[IO.Path]::GetFullPath($fixture);$allowed=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')+'\SaleAppRetention-'
 if($resolved.StartsWith($allowed,[StringComparison]::OrdinalIgnoreCase)-and(Test-Path -LiteralPath $resolved)){Remove-Item -LiteralPath $resolved -Recurse -Force}
}