<# UAT-only API state preservation for nightly PROD -> UAT refresh on R740-SRV.
   Serializes wf.ApiClientKey and wf.ApiClientAuditLog (with schema), encrypts via
   DPAPI LocalMachine into D:\SaleApp\uat\api-state\*.bin (SYSTEM/Administrators ACL),
   and restores rows with IDENTITY preservation after UAT restore. #>
Add-Type -AssemblyName System.Security

function Test-UatApiTablesPresent {
  $cn=New-Object Data.SqlClient.SqlConnection 'Server=lpc:R740-SRV\SQL2008;Database=dbwins_worldfert9_uat;Integrated Security=True;Encrypt=True;TrustServerCertificate=True;Pooling=False;Application Name=SaleApp UAT API state'
  try {
    $cn.Open()
    $cmd=$cn.CreateCommand();$cmd.CommandTimeout=30
    $cmd.CommandText="IF @@SERVERNAME<>N'R740-SRV\SQL2008' OR DB_NAME()<>N'dbwins_worldfert9_uat' OR DB_ID()<>10 RAISERROR('API_STATE_TARGET_REJECTED',16,1); SELECT CASE WHEN OBJECT_ID('wf.ApiClientKey','U') IS NOT NULL AND OBJECT_ID('wf.ApiClientAuditLog','U') IS NOT NULL THEN 1 ELSE 0 END"
    return ([int]$cmd.ExecuteScalar() -eq 1)
  } finally {$cn.Dispose()}
}

function Assert-UatApiStatePath([string]$Path) {
  $root='D:\SaleApp\uat\api-state'
  $full=[IO.Path]::GetFullPath($Path)
  if([IO.Path]::GetDirectoryName($full) -ine $root -or [IO.Path]::GetExtension($full) -ine '.bin') {throw 'API_STATE_PATH_REJECTED'}
  if(-not(Test-Path -LiteralPath $root -PathType Container)){throw 'API_STATE_SECURE_DIRECTORY_REQUIRED'}
  $acl=Get-Acl -LiteralPath $root
  if(-not $acl.AreAccessRulesProtected){throw 'API_STATE_ACL_INHERITS'}
  foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
    if($rule.AccessControlType-eq[Security.AccessControl.AccessControlType]::Allow -and
       $rule.IdentityReference.Value -notin @('S-1-5-18','S-1-5-32-544')) {throw 'API_STATE_ACL_TOO_BROAD'}
  }
}

function Save-UatApiState([string]$Path) {
  Assert-UatApiStatePath $Path
  if (Test-Path -LiteralPath $Path) { throw 'API_STATE_PATH_EXISTS' }
  $cn=New-Object Data.SqlClient.SqlConnection 'Server=lpc:R740-SRV\SQL2008;Database=dbwins_worldfert9_uat;Integrated Security=True;Encrypt=True;TrustServerCertificate=True;Pooling=False;Application Name=SaleApp UAT API state'
  $tx=$null
  try {
    $cn.Open(); $tx=$cn.BeginTransaction([Data.IsolationLevel]::Serializable)
    $cmd=$cn.CreateCommand();$cmd.Transaction=$tx;$cmd.CommandTimeout=60
    $cmd.CommandText="IF @@SERVERNAME<>N'R740-SRV\SQL2008' OR DB_NAME()<>N'dbwins_worldfert9_uat' OR DB_ID()<>10 RAISERROR('API_STATE_TARGET_REJECTED',16,1);"
    [void]$cmd.ExecuteNonQuery()
    $ds=New-Object Data.DataSet 'UatApiState'
    foreach($name in @('ApiClientKey','ApiClientAuditLog')) {
      $cmd.CommandText='SELECT * FROM wf.['+$name+'] WITH (HOLDLOCK)'
      $adapter=New-Object Data.SqlClient.SqlDataAdapter $cmd
      $table=New-Object Data.DataTable $name
      [void]$adapter.Fill($table);[void]$ds.Tables.Add($table)
    }
    $memory=New-Object IO.MemoryStream
    try {
      $ds.WriteXml($memory,[Data.XmlWriteMode]::WriteSchema)
      $cipher=[Security.Cryptography.ProtectedData]::Protect($memory.ToArray(),$null,[Security.Cryptography.DataProtectionScope]::LocalMachine)
      $file=New-Object IO.FileStream($Path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
      try {$file.Write($cipher,0,$cipher.Length);$file.Flush()} finally {$file.Dispose()}
    } finally {$memory.Dispose()}
    $tx.Commit();$tx=$null
  } finally {if($tx){$tx.Rollback();$tx.Dispose()};$cn.Dispose()}
}

function Restore-UatApiState([string]$Path) {
  Assert-UatApiStatePath $Path
  if(-not(Test-Path -LiteralPath $Path -PathType Leaf)){throw 'API_STATE_FILE_MISSING'}
  $plain=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($Path),$null,[Security.Cryptography.DataProtectionScope]::LocalMachine)
  $memory=New-Object IO.MemoryStream(,$plain);$ds=New-Object Data.DataSet
  try {[void]$ds.ReadXml($memory,[Data.XmlReadMode]::ReadSchema)} finally {$memory.Dispose();[Array]::Clear($plain,0,$plain.Length)}
  if($ds.Tables.Count-ne 2 -or -not $ds.Tables.Contains('ApiClientKey') -or -not $ds.Tables.Contains('ApiClientAuditLog')){throw 'API_STATE_CONTENT_INVALID'}
  $cn=New-Object Data.SqlClient.SqlConnection 'Server=lpc:R740-SRV\SQL2008;Database=dbwins_worldfert9_uat;Integrated Security=True;Encrypt=True;TrustServerCertificate=True;Pooling=False;Application Name=SaleApp UAT API state'
  $tx=$null
  try {
    $cn.Open();$tx=$cn.BeginTransaction([Data.IsolationLevel]::Serializable)
    $cmd=$cn.CreateCommand();$cmd.Transaction=$tx;$cmd.CommandTimeout=60
    $cmd.CommandText="IF @@SERVERNAME<>N'R740-SRV\SQL2008' OR DB_NAME()<>N'dbwins_worldfert9_uat' OR DB_ID()<>10 RAISERROR('API_STATE_TARGET_REJECTED',16,1); IF EXISTS(SELECT 1 FROM wf.ApiClientKey WITH(UPDLOCK,HOLDLOCK)) OR EXISTS(SELECT 1 FROM wf.ApiClientAuditLog WITH(UPDLOCK,HOLDLOCK)) RAISERROR('API_STATE_DESTINATION_NOT_EMPTY',16,1);"
    [void]$cmd.ExecuteNonQuery()
    foreach($name in @('ApiClientKey','ApiClientAuditLog')) {
      $options=[Data.SqlClient.SqlBulkCopyOptions]::KeepIdentity -bor [Data.SqlClient.SqlBulkCopyOptions]::CheckConstraints -bor [Data.SqlClient.SqlBulkCopyOptions]::FireTriggers
      $bulk=New-Object Data.SqlClient.SqlBulkCopy($cn,$options,$tx)
      try {
        $bulk.DestinationTableName='wf.['+$name+']';$bulk.BulkCopyTimeout=120
        foreach($column in $ds.Tables[$name].Columns){[void]$bulk.ColumnMappings.Add($column.ColumnName,$column.ColumnName)}
        $bulk.WriteToServer($ds.Tables[$name])
      } finally {$bulk.Close()}
      $cmd.CommandText='SELECT COUNT_BIG(*) FROM wf.['+$name+']'
      if([long]$cmd.ExecuteScalar() -ne [long]$ds.Tables[$name].Rows.Count){throw 'API_STATE_ROW_COUNT_MISMATCH'}
    }
    $tx.Commit();$tx=$null
  } finally {if($tx){$tx.Rollback();$tx.Dispose()};$cn.Dispose()}
}
