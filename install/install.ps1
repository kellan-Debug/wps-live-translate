[CmdletBinding()]
param(
    [string]$SourceDir = ""
)

$ErrorActionPreference = "Stop"
$AppName = "WpsLiveTranslate"
$Version = "1.0.0"
$FolderName = "${AppName}_${Version}"
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $Here
if (-not $SourceDir) {
    $SourceDir = $ProjectRoot
}
if (-not (Test-Path (Join-Path $SourceDir "manifest.xml"))) {
    throw "找不到加载项文件：$SourceDir\manifest.xml。请确认仓库完整。"
}
$RuntimeItems = @("manifest.xml", "ribbon.xml", "package.json", "index.html", "main.js", "js", "ui", "images")

$JsAddons = Join-Path $env:APPDATA "kingsoft\wps\jsaddons"
New-Item -ItemType Directory -Force -Path $JsAddons | Out-Null
$Target = Join-Path $JsAddons $FolderName
if (Test-Path $Target) {
    Remove-Item -LiteralPath $Target -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $Target | Out-Null
foreach ($item in $RuntimeItems) {
    $from = Join-Path $SourceDir $item
    if (-not (Test-Path $from)) { throw "找不到加载项运行文件：$from" }
    Copy-Item -LiteralPath $from -Destination $Target -Recurse -Force
}

$PublishPath = Join-Path $JsAddons "publish.xml"
if (Test-Path $PublishPath) {
    $Stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $Backup = Join-Path $JsAddons "publish.xml.wlt-backup-$Stamp"
    Copy-Item -LiteralPath $PublishPath -Destination $Backup -Force
    try {
        [xml]$doc = New-Object System.Xml.XmlDocument
        $doc.PreserveWhitespace = $true
        $doc.Load($PublishPath)
    } catch {
        throw "现有 publish.xml 不是有效的 XML，未修改它。请先检查：$PublishPath"
    }
} else {
    [xml]$doc = New-Object System.Xml.XmlDocument
    $doc.LoadXml('<?xml version="1.0" encoding="UTF-8"?><jsplugins></jsplugins>')
}

$Root = $doc.DocumentElement
if ($Root.Name -ne "jsplugins") { throw "publish.xml 根节点不是 <jsplugins>，未修改它。" }

# 只替换本加载项自己的条目；不动其它插件的条目。
$nodes = @($Root.SelectNodes("*"))
foreach ($node in $nodes) {
    if ($node.Attributes -and $node.Attributes["name"] -and $node.Attributes["name"].Value -eq $AppName) {
        [void]$Root.RemoveChild($node)
    }
}
$plugin = $doc.CreateElement("jsplugin")
$plugin.SetAttribute("name", $AppName)
$plugin.SetAttribute("type", "wps")
$plugin.SetAttribute("url", $FolderName)
$plugin.SetAttribute("version", $Version)
$plugin.SetAttribute("install", "null")
$plugin.SetAttribute("customDomain", "")
[void]$Root.AppendChild($plugin)
$doc.Save($PublishPath)

Write-Host ""
Write-Host "实时译注加载项已安装：" -ForegroundColor Green
Write-Host "  $Target"
Write-Host "  $PublishPath"
Write-Host ""
Write-Host "下一步：请保存并完全关闭所有 WPS 窗口，再重新打开 WPS 文字。" -ForegroundColor Yellow
Write-Host "然后在顶部最右侧找到「实时译注」->「实时译注面板」。"
