$ErrorActionPreference='Stop'
$root=New-Item -ItemType Directory -Path (Join-Path $PSScriptRoot ('qa-run-'+[guid]::NewGuid().ToString('N')))
$env:FRAMEPRESS_FFMPEG=(Get-Command ffmpeg.exe).Source
$env:FRAMEPRESS_FFPROBE=(Get-Command ffprobe.exe).Source
$env:NEONCOMPRESS_TEST_DVD=Join-Path $PSScriptRoot 'framepress-dvd-ui-Kq1kCl\DVD sintético'
$env:NEONCOMPRESS_TEST_TEMP=$env:NEONCOMPRESS_TEST_ROOT=$env:TMP=$env:TEMP=$root.FullName
Push-Location (Join-Path $PSScriptRoot 'framepress-source')
try { node --test --test-concurrency=1 scripts/*.test.cjs; if ($LASTEXITCODE) {throw 'Hay fallos en las pruebas'} }
finally { Pop-Location }
