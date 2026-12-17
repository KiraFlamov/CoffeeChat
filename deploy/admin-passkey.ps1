#requires -Version 5.1
param([ValidateSet('prod','staging')][string]$Stand='staging',[switch]$Retire,[switch]$CheckOnly)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$root=Split-Path $PSScriptRoot
$settings=Get-Content "$root/.secrets/$Stand.outputs.env" -Raw | ConvertFrom-StringData
$env:COFFEECHAT_WEB_ORIGIN=$settings.WEB_URL
if ($Stand -eq 'prod'){
 $env:COFFEECHAT_ADMIN_PUBLIC_KEY=(Get-Content "$root/deploy/terraform/envs/prod/admin.pub" -Raw).Trim()
 $file="$HOME/AppData/Local/CoffeeChat/prod/admin.dpapi"
 if($settings.API_URL -cne $settings.WEB_URL -or $settings.API_URL -cnotmatch '^https://[a-z0-9.-]+\.apigw\.yandexcloud\.net$'){throw 'Проверьте адрес prod'}
}else{
 $env:COFFEECHAT_ADMIN_PUBLIC_KEY=(Get-Content "$root/web/.env.staging.local" -Raw | ConvertFrom-StringData).VITE_ADMIN_PUBLIC_KEY
 $file="$HOME/AppData/Local/CoffeeChat/staging-admin.dpapi"
 if($settings.WEB_URL -ne 'https://coffeechat-staging.website.yandexcloud.net' -or $settings.API_URL -cnotmatch '^https://[a-z0-9.-]+\.apigw\.yandexcloud\.net$'){throw 'Проверьте адрес staging'}
}
$admin=Join-Path ([IO.Path]::GetTempPath()) ("coffee-admin-"+[guid]::NewGuid()+".exe")
try {
 go -C "$root/server" build -o $admin ./cmd/admin
 if($LASTEXITCODE){throw 'Не удалось собрать CLI'}
 if($CheckOnly){
  if(!(Test-Path -LiteralPath $file)){throw 'Ключ не найден'}
  Write-Host "Проверка успешна. $Stand $env:COFFEECHAT_WEB_ORIGIN"
  return
 }
 $request=Read-Host 'Вставьте публичную заявку Passkey с экрана панели'
 if($request -cnotmatch '^[A-Za-z0-9_-]{1,2048}$'){throw 'Ошибка формата'}
 $fp=& $admin inspect $request
 if($LASTEXITCODE -or !$fp){throw 'Неверная заявка'}
 $action=if($Retire){'retire'}else{'grant'}
 Write-Host "$Stand $action  $env:COFFEECHAT_WEB_ORIGIN"
 Write-Host "Отпечаток Passkey  $fp"
 if((Read-Host 'Сверьте весь отпечаток с устройством. Для подтверждения введите последние 8 символов') -cne $fp.Substring(56)){throw 'Отмена'}
 $proc=[Diagnostics.ProcessStartInfo]::new($admin)
 $proc.UseShellExecute=$false
 $proc.RedirectStandardInput=$true
 $proc.RedirectStandardOutput=$true
 # Both arguments have been restricted to the base64url alphabet.
 $proc.Arguments="$action $request"
 $child=[Diagnostics.Process]::Start($proc)
 try {
  $seed=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($file),$null,'CurrentUser')
  try {$child.StandardInput.BaseStream.Write($seed,0,$seed.Length)} finally {[Array]::Clear($seed,0,$seed.Length)}
 }finally{$child.StandardInput.Close()}
 $body=$child.StandardOutput.ReadToEnd()
 $child.WaitForExit()
 if($child.ExitCode -ne 0 -or !$body){throw 'Ошибка подписи'}
 $null=Invoke-RestMethod -Uri "$($settings.API_URL)/admin-api" -Headers @{Origin=$settings.WEB_URL} -Method Post -ContentType 'application/json' -Body $body -MaximumRedirection 0 -TimeoutSec 20
 Write-Host "Готово ($action). Сохраните публичную заявку для отзыва ключа."
}finally{if(Test-Path -LiteralPath $admin){Remove-Item -LiteralPath $admin}}
