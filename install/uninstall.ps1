$ErrorActionPreference = "Stop"
$AppName = "WpsLiveTranslate"
$JsAddons = Join-Path $env:APPDATA "kingsoft\wps\jsaddons"
$PublishPath = Join-Path $JsAddons "publish.xml"

# 删除本加载项的所有版本目录（只匹配本加载项的前缀）。
if (Test-Path $JsAddons) {
    Get-ChildItem -LiteralPath $JsAddons -Directory -Filter "${AppName}_*" -ErrorAction SilentlyContinue | ForEach-Object {
        Remove-Item -LiteralPath $_.FullName -Recurse -Force
        Write-Host "已删除目录：$($_.FullName)"
    }
}

if (Test-Path $PublishPath) {
    try {
        $doc = New-Object System.Xml.XmlDocument
        $doc.Load($PublishPath)
        $Root = $doc.DocumentElement
        $removed = 0
        foreach ($node in @($Root.SelectNodes("*"))) {
            if ($node.Attributes -and $node.Attributes["name"] -and $node.Attributes["name"].Value -eq $AppName) {
                [void]$Root.RemoveChild($node)
                $removed++
            }
        }
        if ($removed -gt 0) {
            $doc.Save($PublishPath)
            Write-Host "已从 publish.xml 移除 $removed 条加载项登记。"
        }
    } catch {
        Write-Host "读取 publish.xml 失败，未修改它：$PublishPath" -ForegroundColor Yellow
    }
}

Write-Host "卸载完成。请重启 WPS 生效。" -ForegroundColor Green
Write-Host "提示：API Key 保存在 WPS 加载项存储中，本脚本不直接清理；如需清理，请在卸载前到加载项设置里清空并保存。"
