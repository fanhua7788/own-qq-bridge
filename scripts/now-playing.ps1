# now-playing.ps1 · 读 Windows 全局媒体会话（SMTC），输出一行 base64
# 只读，不控制播放。没有媒体会话时输出 playing:false 的那一份。
#
# 为什么是 base64 而不是 JSON 明文：
# PowerShell 5.1 往「重定向的 stdout」写字符串时用的是控制台代码页（中文系统 936/GBK），
# 桥接那边 Node 按 UTF-8 解码，中文歌名就成了乱码（2026-10-26 实测存进缓存的是 "˵ɢ??ɢ"）。
# 在脚本里设 [Console]::OutputEncoding = UTF8 对重定向输出无效，所以改成：
# 脚本自己把 JSON 编成 UTF-8 字节再 base64，桥接解码 —— 与控制台代码页彻底无关。
# 行首标记 B64: ；桥接同时兼容没有标记的旧式纯 JSON 输出。
$ErrorActionPreference = 'Stop'

Function Emit($obj) {
  $json = $obj | ConvertTo-Json -Compress
  $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json))
  Write-Output ('B64:' + $b64)
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]
  Function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
  }
  [void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
  $manager = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  $session = $manager.GetCurrentSession()
  if ($null -eq $session) {
    Emit ([ordered]@{ playing = $false; status = 'Closed'; reason = 'no-media-session' })
    exit 0
  }
  $props = Await ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
  $playback = $session.GetPlaybackInfo()
  $status = if ($playback -and $playback.PlaybackStatus) { $playback.PlaybackStatus.ToString() } else { 'Unknown' }
  Emit ([ordered]@{
    playing = ($status -eq 'Playing')
    status  = $status
    title   = [string]$props.Title
    artist  = [string]$props.Artist
    album   = [string]$props.AlbumTitle
    source  = [string]$session.SourceAppUserModelId
  })
} catch {
  Emit ([ordered]@{ playing = $false; status = 'Error'; error = $_.Exception.Message })
}
