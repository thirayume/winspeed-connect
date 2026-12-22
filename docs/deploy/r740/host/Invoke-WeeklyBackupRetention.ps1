<# Owner policy, 18 December 2026: daily 21:00 backup & daily 21:00 cleanup.
   Wait for that day's verified dbwins_worldfert9 + dbwins_worldfert2 backups.
   Keep only the latest 7 days of verified backups for dbwins_worldfert9 and
   dbwins_worldfert2 (at least newest 2 per DB). Always clean up finished deploy
   temp backups (*_predeploy_*.bak) and legacy _uat recovery backups.
   Default is plan-only. Never recurse, mirror, touch app flags or write SQL.
   Unknown/manual files remain untouched. #>
[CmdletBinding()]
param([switch]$Apply,[switch]$WaitForCurrentBackup,[switch]$LibraryOnly)
$ErrorActionPreference='Stop'
$script:backupRoot='D:\MSSQL\MSSQL10_50.SQL2008\Backup'
$script:logRoot='D:\SaleApp\backup-retention-logs'
$script:manifestRoot='D:\SaleApp\backup-logs'
$script:retentionDays=7
function Get-RetentionCutoff([DateTime]$Now) {
 return $Now.Date.AddDays(-($script:retentionDays-1))
}
function Get-RetentionSha256([string]$Path) {
 # Native Windows CNG avoids managed SHA throughput on multi-GB SQL backups.
 $hash=New-Object Security.Cryptography.SHA256Cng
 $stream=New-Object IO.FileStream($Path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read,1048576,[IO.FileOptions]::SequentialScan)
 try{return ([BitConverter]::ToString($hash.ComputeHash($stream))).Replace('-','').ToUpperInvariant()}finally{$stream.Dispose();$hash.Dispose()}
}
function Resolve-RetentionPath([string]$Path) {
 $root=[IO.Path]::GetFullPath($script:backupRoot).TrimEnd('\')+'\';$resolved=[IO.Path]::GetFullPath($Path)
 if(-not$resolved.StartsWith($root,[StringComparison]::OrdinalIgnoreCase)-or$resolved.Substring($root.Length).Contains('\')-or[IO.Path]::GetExtension($resolved)-ine'.bak'){throw 'RETENTION_PATH_OUTSIDE_BACKUP_ROOT'}
 return $resolved
}
function Get-NightlyBackupKind([string]$Name) {
 if($Name-match'^(dbwins_worldfert9|dbwins_worldfert2)_(\d{8})_(\d{6})\.bak$'){
  $date=[DateTime]::MinValue
  if(-not[DateTime]::TryParseExact(($Matches[2]+$Matches[3]),'yyyyMMddHHmmss',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::None,[ref]$date)){return $null}
  return [pscustomobject]@{database=$Matches[1];kind='legacy-nightly';date=$date}
 }
 if($Name-match'^(dbwins_worldfert9|dbwins_worldfert2)_verified-\d{8}-\d{6}-[a-z0-9]+_full\.bak$'){
  return [pscustomobject]@{database=$Matches[1];kind='verified-manifest';date=$null}
 }
 if($Name-match'^(dbwins_worldfert9|dbwins_worldfert2)_predeploy_(\d{8})-(\d{6})\.bak$'){
  $date=[DateTime]::MinValue
  if(-not[DateTime]::TryParseExact(($Matches[2]+$Matches[3]),'yyyyMMddHHmmss',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::None,[ref]$date)){return $null}
  return [pscustomobject]@{database=$Matches[1];kind='predeploy-temp';date=$date}
 }
 if($Name-match'^dbwins_worldfert9_uat_verified-\d{8}-\d{6}-[a-z0-9]+_recovery\.bak$'){
  return [pscustomobject]@{database='dbwins_worldfert9_uat';kind='uat-recovery';date=$null}
 }
 return $null
}
function Invoke-RetentionSql([string]$Text,[hashtable]$Parameters=@{},[switch]$Rows) {
 $c=New-Object Data.SqlClient.SqlConnection 'Server=lpc:R740-SRV\SQL2008;Database=master;Integrated Security=True;Encrypt=True;TrustServerCertificate=True;Pooling=False;Application Name=SaleApp backup retention verification'
 try{
  $c.Open();$q=$c.CreateCommand();$q.CommandTimeout=600;$q.CommandText=$Text
  foreach($key in $Parameters.Keys){[void]$q.Parameters.AddWithValue('@'+$key,$Parameters[$key])}
  if($Rows){$r=$q.ExecuteReader();$values=@();while($r.Read()){$row=@{};for($i=0;$i-lt$r.FieldCount;$i++){$v=$r.GetValue($i);$row[$r.GetName($i)]=if($v-is[DBNull]){$null}else{$v}};$values+=,$row};$r.Close();return ,$values}
  [void]$q.ExecuteNonQuery()
 }finally{$c.Dispose()}
}
function Save-RetentionAudit {
 $temp=$script:auditPath+'.tmp';[IO.File]::WriteAllText($temp,($script:audit|ConvertTo-Json -Depth 10),(New-Object Text.UTF8Encoding($false)));Move-Item -LiteralPath $temp -Destination $script:auditPath -Force
}
function Get-RetentionTotalBytes($Candidates) {
 # Windows PowerShell 5.1 Measure-Object cannot measure OrderedDictionary keys.
 $total=[long]0;foreach($candidate in $Candidates){$total+=[long]$candidate.bytes};return $total
}
function Assert-DeletionCandidate($Candidate,[DateTime]$Now,[Nullable[DateTime]]$ProofStartedAt=$null) {
 $path=Resolve-RetentionPath $Candidate.file;$file=Get-Item -LiteralPath $path
 $kind=if($Candidate.kind){[string]$Candidate.kind}else{'verified-manifest'}
 switch($kind){
  'predeploy-temp'{
   if(-not(($ProofStartedAt-and$file.LastWriteTime-lt$ProofStartedAt)-or$file.LastWriteTime-lt$Now.AddMinutes(-180))){throw 'RETENTION_PREDEPLOY_STILL_ACTIVE'}
  }
  'uat-recovery'{}
  default{
   if($file.LastWriteTime-ge(Get-RetentionCutoff $Now)){throw 'RETENTION_CANDIDATE_WITHIN_7_DAYS'}
  }
 }
 if($file.Length-ne$Candidate.bytes-or$file.LastWriteTimeUtc.Ticks-ne$Candidate.lastWriteTicks){throw 'RETENTION_CANDIDATE_CHANGED'}
 if((Get-RetentionSha256 $path)-ine$Candidate.sha256){throw 'RETENTION_CANDIDATE_HASH_CHANGED'}
 return $path
}
function Remove-ValidatedBackups($Candidates,[DateTime]$Now,[switch]$Apply,[Nullable[DateTime]]$ProofStartedAt=$null) {
 # Validate the entire set before deleting the first file.
 $paths=@();foreach($candidate in $Candidates){$paths+=,(Assert-DeletionCandidate $candidate $Now $ProofStartedAt)}
 if($Apply){foreach($path in $paths){Remove-Item -LiteralPath $path -Force;$script:audit.deleted+=,$path;Save-RetentionAudit}}
 return $paths.Count
}
function Find-CurrentBackupProof([DateTime]$NotBefore) {
 $files=@(Get-ChildItem -LiteralPath $script:manifestRoot -Filter 'verified-*.json' -File|Sort-Object LastWriteTime -Descending)
 foreach($file in $files){
  $m=Get-Content -LiteralPath $file.FullName -Raw|ConvertFrom-Json
  if(-not$m.startedAt-or$m.backupOnly){continue}
  $started=[DateTime]::Parse($m.startedAt)
  if($started-lt$NotBefore){continue}
  $prodBackups=@($m.backups|Where-Object{$_.database-in@('dbwins_worldfert9','dbwins_worldfert2')-and$_.checksumVerified})
  if($prodBackups.Count-ne2){continue}
  foreach($b in $prodBackups){
   $path=Resolve-RetentionPath $b.file
   if((Get-Item -LiteralPath $path).Length-ne$b.bytes-or(Get-RetentionSha256 $path)-ine$b.sha256){throw 'LATEST_BACKUP_HASH_CHANGED'}
   Invoke-RetentionSql 'RESTORE VERIFYONLY FROM DISK=@file WITH CHECKSUM;' @{file=$path}
  }
  return [pscustomobject]@{file=$file.FullName;manifest=$m;startedAt=$started}
 }
 return $null
}
function Start-WeeklyBackupRetention {
 if($env:COMPUTERNAME-cne'R740-SRV'){throw 'RETENTION_HOST_REJECTED'}
 $now=Get-Date
 $guard=Invoke-RetentionSql "SELECT CASE WHEN @@SERVERNAME=N'R740-SRV\SQL2008' AND IS_SRVROLEMEMBER('sysadmin')=1 AND DB_ID(N'dbwins_worldfert9')=7 AND DB_ID(N'dbwins_worldfert9_uat')=10 AND DB_ID(N'dbwins_worldfert2')=9 THEN 1 ELSE 0 END ValidTarget;" @{} -Rows
 if($guard[0].ValidTarget-ne1){throw 'RETENTION_SERVER_IDENTITY_REJECTED'}
 $cycleAnchor=if($now.Hour-lt20-or($now.Hour-eq20-and$now.Minute-lt55)){$now.Date.AddDays(-1).AddHours(20).AddMinutes(55)}else{$now.Date.AddHours(20).AddMinutes(55)}
 $deadline=$now.AddHours(2);$proof=$null
 do{
  $task=Get-ScheduledTask -TaskName 'AUTO Backup SQL2008' -TaskPath '\'
  if($task.State-ne'Running'){$proof=Find-CurrentBackupProof $cycleAnchor;if($proof){break}}
  if(-not$WaitForCurrentBackup-or(Get-Date)-ge$deadline){throw 'CURRENT_NIGHTLY_VERIFIED_CYCLE_REQUIRED_NO_DELETION'}
  Start-Sleep -Seconds 30
 }while($true)
 $mutex=New-Object Threading.Mutex($false,'Global\SaleAppVerifiedNightlyBackup');$held=$false
 try{
  $held=$mutex.WaitOne(0);if(-not$held){throw 'BACKUP_CYCLE_IS_RUNNING_NO_DELETION'}
  $now=Get-Date;$cutoff=Get-RetentionCutoff $now
  if(-not(Test-Path -LiteralPath $script:logRoot)){New-Item -ItemType Directory -Path $script:logRoot|Out-Null}
  $script:auditPath=Join-Path $script:logRoot ('retention-'+(Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[Guid]::NewGuid().ToString('N').Substring(0,8)+'.json')
  $script:audit=[ordered]@{startedAt=$now.ToString('o');identity=[Security.Principal.WindowsIdentity]::GetCurrent().Name;sessionId=[Diagnostics.Process]::GetCurrentProcess().SessionId;runnerSha256=(Get-FileHash -LiteralPath $PSCommandPath).Hash;policy='daily21-cleanup-keep7d-prod-co2-only';cutoff=$cutoff.ToString('o');apply=[bool]$Apply;success=$false;proof=$proof.file;files=@();deleted=@();preservedUnknown=0;freeBefore=(Get-PSDrive D).Free}
  Save-RetentionAudit
  $owned=@{}
  foreach($mf in @(Get-ChildItem -LiteralPath $script:manifestRoot -Filter 'verified-*.json' -File)){
   $m=Get-Content -LiteralPath $mf.FullName -Raw|ConvertFrom-Json
   foreach($b in @($m.backups)){if($b.checksumVerified-and$b.sha256-match'^[0-9a-fA-F]{64}$'){$owned[$b.file.ToLowerInvariant()]=$b}}
  }
  $known=@()
  foreach($file in @(Get-ChildItem -LiteralPath $script:backupRoot -File)){
   if($file.Attributes-band[IO.FileAttributes]::ReparsePoint){$audit.preservedUnknown++;continue}
   $kind=Get-NightlyBackupKind $file.Name
   if(-not$kind-or($kind.kind-eq'verified-manifest'-and-not$owned.ContainsKey($file.FullName.ToLowerInvariant()))){$audit.preservedUnknown++;continue}
   $known+=,[pscustomobject]@{file=$file;database=$kind.database;kind=$kind}
  }
  $protected=@($known|Where-Object{$_.kind.kind-in@('legacy-nightly','verified-manifest')-and$_.database-in@('dbwins_worldfert9','dbwins_worldfert2')}|Group-Object database|ForEach-Object{$_.Group|Sort-Object {$_.file.LastWriteTime} -Descending|Select-Object -First 2}|ForEach-Object{$_.file.FullName})
  foreach($item in $known){
   $file=$item.file;$k=$item.kind.kind
   if($k-in@('legacy-nightly','verified-manifest')){
    if($file.FullName-in$protected-or$file.LastWriteTime-ge$cutoff){continue}
    $path=Resolve-RetentionPath $file.FullName
    $header=@(Invoke-RetentionSql 'RESTORE HEADERONLY FROM DISK=@file;' @{file=$path} -Rows)
    if($header.Count-ne1-or$header[0].BackupType-ne1-or$header[0].DatabaseName-cne$item.database-or$header[0].ServerName-ine'R740-SRV\SQL2008'-or[DateTime]$header[0].BackupFinishDate-ge$cutoff){throw 'EXPIRED_BACKUP_HEADER_REJECTED'}
    if($k-eq'legacy-nightly'-and([DateTime]$header[0].BackupStartDate).Date-ne$item.kind.date.Date){throw 'LEGACY_BACKUP_DATE_MISMATCH'}
    Invoke-RetentionSql 'RESTORE VERIFYONLY FROM DISK=@file;' @{file=$path}
    $hash=Get-RetentionSha256 $path
    if($k-eq'verified-manifest'-and$hash-ine$owned[$path.ToLowerInvariant()].sha256){throw 'MANIFEST_BACKUP_CHANGED'}
   }elseif($k-eq'predeploy-temp'){
    if(-not(($file.LastWriteTime-lt$proof.startedAt)-or$file.LastWriteTime-lt$now.AddMinutes(-180))){continue}
    $path=Resolve-RetentionPath $file.FullName
    $header=@(Invoke-RetentionSql 'RESTORE HEADERONLY FROM DISK=@file;' @{file=$path} -Rows)
    if($header.Count-ne1-or$header[0].BackupType-ne1-or$header[0].DatabaseName-cne$item.database-or$header[0].ServerName-ine'R740-SRV\SQL2008'-or([DateTime]$header[0].BackupStartDate).Date-ne$item.kind.date.Date){throw 'PREDEPLOY_BACKUP_HEADER_REJECTED'}
    Invoke-RetentionSql 'RESTORE VERIFYONLY FROM DISK=@file;' @{file=$path}
    $hash=Get-RetentionSha256 $path
   }elseif($k-eq'uat-recovery'){
    $path=Resolve-RetentionPath $file.FullName
    $header=@(Invoke-RetentionSql 'RESTORE HEADERONLY FROM DISK=@file;' @{file=$path} -Rows)
    if($header.Count-ne1-or$header[0].BackupType-ne1-or$header[0].DatabaseName-cne'dbwins_worldfert9_uat'-or$header[0].ServerName-ine'R740-SRV\SQL2008'){throw 'UAT_RECOVERY_HEADER_REJECTED'}
    Invoke-RetentionSql 'RESTORE VERIFYONLY FROM DISK=@file;' @{file=$path}
    $hash=Get-RetentionSha256 $path
    if($owned.ContainsKey($path.ToLowerInvariant())-and$hash-ine$owned[$path.ToLowerInvariant()].sha256){throw 'MANIFEST_BACKUP_CHANGED'}
   }else{continue}
   $audit.files+=,[ordered]@{file=$path;database=$item.database;kind=$k;bytes=$file.Length;lastWriteTicks=$file.LastWriteTimeUtc.Ticks;sha256=$hash;headerVerified=$true;restoreVerifyPassed=$true}
   Save-RetentionAudit
  }
  $audit.plannedCount=$audit.files.Count;$audit.plannedBytes=Get-RetentionTotalBytes $audit.files;Save-RetentionAudit
  # A plan already verified every file above. Revalidate the entire set again
  # immediately before a real deletion, not for a second no-delete hash pass.
  $count=$audit.files.Count
  if($Apply){$count=Remove-ValidatedBackups $audit.files $now -Apply -ProofStartedAt $proof.startedAt}
  $audit.success=$true;$audit.finishedAt=(Get-Date).ToString('o');$audit.freeAfter=(Get-PSDrive D).Free;Save-RetentionAudit
  'BACKUP_RETENTION_VERIFIED planned='+$count+' deleted='+$audit.deleted.Count+' apply='+[bool]$Apply
 }catch{if($script:audit){$audit.error=$_.Exception.Message;$audit.errorScriptStack=$_.ScriptStackTrace;Save-RetentionAudit};throw}
 finally{if($held){$mutex.ReleaseMutex()};$mutex.Dispose()}
}
if(-not$LibraryOnly){Start-WeeklyBackupRetention}