# Ярлык «Job Finder» на рабочем столе (NFR-25): запускает launcher.ts свёрнутым окном, без терминала.
$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node -ErrorAction Stop).Source
$desktop = [Environment]::GetFolderPath('Desktop')
$path = Join-Path $desktop 'Job Finder.lnk'

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($path)
$shortcut.TargetPath = $node
$shortcut.Arguments = '"' + (Join-Path $root 'launcher.ts') + '"'
$shortcut.WorkingDirectory = $root
$shortcut.WindowStyle = 7  # свёрнуто: окно лаунчера живёт доли секунды
$shortcut.Description = 'Job Finder — поиск работы'
$shortcut.Save()

Write-Output "Ярлык создан: $path"
