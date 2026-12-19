$ErrorActionPreference = 'Stop'
$project = Join-Path $env:USERPROFILE 'Desktop\barbearia-mvp'
$javaDir = 'android\app\src\main\java\com\barberworld\app'
$files = @(
 @('www\revenda-login.js','www\revenda-login.js','218EF5DAC1BE2FD85F476C441620FB5A9757FA33CEE3DC3B7670D33EBF887713'),
 @('www\index.html','www\index.html','8EC888B1C18B91332EBF0B4C1417FAAD58B4BAF0D26BD95093C41A5D751003BB'),
 @('android\MainActivity.java',"$javaDir\MainActivity.java",'4A40B3520613C9EB1EAC61FDE3E3732900C1531DD63404DFB5F84D6EE897F813'),
 @('android\GaleriaBW.java',"$javaDir\GaleriaBW.java",'')
)
foreach($f in $files){
 $src=Join-Path $PSScriptRoot $f[0]
 $dst=Join-Path $project $f[1]
 $expected=(Get-FileHash -LiteralPath $src).Hash
 if(Test-Path -LiteralPath $dst){
  $before=(Get-FileHash -LiteralPath $dst).Hash
  if($before -ne $f[2] -and $before -ne $expected){throw "Arquivo alterado, confira antes de instalar. $dst"}
 }elseif($f[2]){throw "Arquivo ausente. $dst"}
}
node --check (Join-Path $PSScriptRoot 'www\revenda-login.js')
if($LASTEXITCODE){throw 'Erro no JavaScript.'}
$backup=Join-Path $env:USERPROFILE ('Desktop\BW-BackupGaleria-'+(Get-Date -Format yyyyMMdd-HHmmss))
New-Item -ItemType Directory -Path $backup | Out-Null
foreach($f in $files){
 $dst=Join-Path $project $f[1]
 if(Test-Path -LiteralPath $dst){Copy-Item -LiteralPath $dst -Destination $backup}
}
Write-Host "Backup em $backup"
foreach($f in $files){
 $src=Join-Path $PSScriptRoot $f[0]
 $dst=Join-Path $project $f[1]
 Copy-Item -LiteralPath $src -Destination $dst -Force
 if((Get-FileHash -LiteralPath $dst).Hash -ne (Get-FileHash -LiteralPath $src).Hash){throw "Copia incompleta. $dst"}
}
Push-Location $project
try{
 & '.\node_modules\.bin\cap.cmd' sync android
 if($LASTEXITCODE){throw 'Falha na sincronizacao.'}
 $studio='C:\Program Files\Android\Android Studio\jbr'
 if(Test-Path -LiteralPath $studio){$env:JAVA_HOME=$studio}
 & '.\android\gradlew.bat' -p android :app:assembleDebug
 if($LASTEXITCODE){throw 'Falha ao gerar APK. Confira o log acima.'}
 $apk=Get-Item 'android\app\build\outputs\apk\debug\app-debug.apk'
 Write-Host "APK de teste gerado em $($apk.FullName)" -ForegroundColor Green
}finally{Pop-Location}
