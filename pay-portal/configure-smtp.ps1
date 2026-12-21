$ErrorActionPreference='Stop'
Set-Location -LiteralPath $PSScriptRoot
$env:WRANGLER_SEND_METRICS='false'
Write-Host '为 suira-pay 配置管理员 QQ 邮箱的 SMTP 发信授权码。'
Write-Host '授权码将保存为 Cloudflare Worker 加密机密，电脑关机后仍可在手机上回复。'
Write-Host '不要输入 QQ 登录密码、短信验证码或邮箱登录验证码。关闭窗口即可取消。'
$secret=Read-Host '粘贴 QQ 邮箱 SMTP 授权码后回车（输入隐藏）' -AsSecureString
$ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try {
  $value=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr).Trim()
  if ($value -notmatch '^[A-Za-z0-9]{12,64}$') {throw '授权码格式不正确，未保存'}
  $value | & npx.cmd --yes wrangler@4.176.0 secret put QQ_SMTP_AUTH --name suira-pay
  if ($LASTEXITCODE) {throw '没有完成配置，请检查 Cloudflare 登录状态'}
  Write-Host '已保存。请刷新手机上的反馈管理页面。首次发送时会验证 QQ 邮箱授权。'
} finally {
  $value=$null
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
  $secret.Dispose()
}
