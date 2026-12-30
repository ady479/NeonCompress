$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
$built=Get-Content (Join-Path $root 'neon-package/built.json') -Raw | ConvertFrom-Json
$z=(Resolve-Path "$env:LOCALAPPDATA\electron-builder\Cache\7zip@1.0.0\7zip-win-x64-*/bin/7za.exe")[0].Path
$dir=New-Item -ItemType Directory -Path (Join-Path $PSScriptRoot ('nsis-'+[guid]::NewGuid().ToString('N')))
if([IO.Path]::GetFileName($built.setup) -ne 'NeonCompress-1.2.6-Instalador-x64.exe'){throw 'Incorrect version'}
if((Get-FileHash -LiteralPath $built.setup).Hash -ne $built.sha256){throw 'Installer hash mismatch'}
& $z x '-y' "-o$($dir.FullName)" $built.setup *> (Join-Path $dir.FullName 'extraction.log')
if ($LASTEXITCODE -gt 1) {throw 'Failed to read installer'}
$folder=Split-Path $built.exe -Parent
$verified=foreach($file in Get-ChildItem -LiteralPath $folder -Recurse -File){
  $leaf=[IO.Path]::GetRelativePath($folder,$file.FullName)
  $to=Join-Path $dir.FullName $leaf
  $digest=(Get-FileHash -LiteralPath $file.FullName).Hash
  if((Get-FileHash -LiteralPath $to).Hash -ne $digest){throw "File mismatch $leaf"}
  [ordered]@{name=$leaf;bytes=$file.Length;sha256=$digest}
}
$exe=Get-Item (Join-Path $dir.FullName 'NeonCompress.exe')
$pe=[IO.File]::ReadAllBytes($exe.FullName)
$machine=[BitConverter]::ToUInt16($pe,([BitConverter]::ToInt32($pe,60)+4))
if($machine -ne 0x8664 -or $exe.VersionInfo.ProductVersion -notlike '1.2.6*'){throw 'Bad version or processor architecture'}
$summary=[ordered]@{version=$exe.VersionInfo.ProductVersion;architecture='x64';sha256=$built.sha256;bytes=(Get-Item $built.setup).Length;assets=$built.assets.Count;files=$verified.Count;matches=$verified}
$summary | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $PSScriptRoot 'nsis-check.json') -Encoding utf8
[pscustomobject]$summary | Select-Object -Property version,architecture,sha256,bytes,assets,files | Format-List
Get-Content (Join-Path $dir.FullName 'extraction.log') -Tail 18
