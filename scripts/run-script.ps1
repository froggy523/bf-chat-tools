# run-script — interactive menu for scripts/commands/*.ps1
#
# Usage (from repo root):
#   .\scripts\run-script.ps1
#   .\scripts\run-script.ps1 marketing          # filter by name/description
#   .\scripts\run-script.ps1 -Filter release
#   .\scripts\run-script.ps1 -Once              # exit after one run (default: return to menu)

param(
    [Parameter(Position = 0)]
    [string] $Filter = '',

    [switch] $Once
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$CommandsDir = Join-Path $PSScriptRoot 'commands'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

if (-not (Test-Path -LiteralPath $CommandsDir)) {
    throw "Commands folder not found: $CommandsDir"
}

function Get-CommandScripts {
    Get-ChildItem -LiteralPath $CommandsDir -Filter '*.ps1' -File |
        Sort-Object Name
}

function Get-ScriptMeta {
    param([System.IO.FileInfo] $File)

    $name = [System.IO.Path]::GetFileNameWithoutExtension($File.Name)
    $description = ''

    foreach ($line in Get-Content -LiteralPath $File.FullName -TotalCount 8) {
        # Headers look like: # /at-name — description
        if ($line -match '^\s*#\s*/\S+\s+[—\-]+\s*(.+)$') {
            $description = $Matches[1].Trim().TrimEnd('.')
            break
        }
        if ($line -match '^\s*#\s+(.+)$' -and $line -notmatch '^\s*#\s*Usage') {
            $description = $Matches[1].Trim().TrimEnd('.')
            break
        }
    }

    [pscustomobject]@{
        Name        = $name
        Description = $description
        Path        = $File.FullName
    }
}

function Show-Menu {
    param(
        [object[]] $Items,
        [string] $ActiveFilter
    )

    Write-Host ''
    Write-Host 'Halo Scan scripts' -ForegroundColor Cyan
    if ($ActiveFilter) {
        Write-Host ("  filter: {0}" -f $ActiveFilter) -ForegroundColor DarkGray
    }
    Write-Host ("  {0} script(s) in scripts/commands/" -f $Items.Count) -ForegroundColor DarkGray
    Write-Host ''

    $width = ($Items | ForEach-Object { $_.Name.Length } | Measure-Object -Maximum).Maximum
    if (-not $width) { $width = 12 }

    for ($i = 0; $i -lt $Items.Count; $i++) {
        $item = $Items[$i]
        $num = ('{0,2}' -f ($i + 1))
        $label = $item.Name.PadRight($width)
        if ($item.Description) {
            Write-Host ("  {0}. {1}  {2}" -f $num, $label, $item.Description)
        } else {
            Write-Host ("  {0}. {1}" -f $num, $label)
        }
    }

    Write-Host ''
    Write-Host '  R. Refresh list' -ForegroundColor DarkGray
    Write-Host '  F. Set filter' -ForegroundColor DarkGray
    Write-Host '  C. Clear filter' -ForegroundColor DarkGray
    Write-Host '  Q. Quit' -ForegroundColor DarkGray
    Write-Host ''
}

function Select-Filtered {
    param(
        [object[]] $All,
        [string] $ActiveFilter
    )

    if (-not $ActiveFilter) { return @($All) }

    $needle = $ActiveFilter.Trim()
    @($All | Where-Object {
        $_.Name -like "*$needle*" -or
        $_.Description -like "*$needle*"
    })
}

$allScripts = @(Get-CommandScripts | ForEach-Object { Get-ScriptMeta -File $_ })
$activeFilter = $Filter

while ($true) {
    $items = @(Select-Filtered -All $allScripts -ActiveFilter $activeFilter)

    if ($items.Count -eq 0) {
        Write-Host ''
        Write-Host 'No scripts matched.' -ForegroundColor Yellow
        if ($activeFilter) {
            Write-Host ("  filter: {0}" -f $activeFilter) -ForegroundColor DarkGray
        }
        Write-Host '  F = set filter, C = clear filter, Q = quit' -ForegroundColor DarkGray
        Write-Host ''
    } else {
        Show-Menu -Items $items -ActiveFilter $activeFilter
    }

    $choice = Read-Host 'Select number (or R/F/C/Q)'
    if (-not $choice) { continue }

    $choice = $choice.Trim()

    switch -Regex ($choice) {
        '^[Qq]$' {
            Write-Host 'Bye.' -ForegroundColor DarkGray
            exit 0
        }
        '^[Rr]$' {
            $allScripts = @(Get-CommandScripts | ForEach-Object { Get-ScriptMeta -File $_ })
            continue
        }
        '^[Ff]$' {
            $activeFilter = (Read-Host 'Filter (name or description)').Trim()
            continue
        }
        '^[Cc]$' {
            $activeFilter = ''
            continue
        }
        '^\d+$' {
            $index = [int]$choice - 1
            if ($index -lt 0 -or $index -ge $items.Count) {
                Write-Host 'Invalid selection.' -ForegroundColor Yellow
                continue
            }

            $selected = $items[$index]
            $extra = Read-Host ("Args for {0} (optional)" -f $selected.Name)

            Write-Host ''
            Write-Host ("-> Running {0}" -f $selected.Name) -ForegroundColor Cyan
            if ($extra) {
                Write-Host ("   args: {0}" -f $extra) -ForegroundColor DarkGray
            }
            Write-Host ''

            Push-Location $RepoRoot
            try {
                if ($extra) {
                    $argList = @(
                        '-NoProfile'
                        '-ExecutionPolicy', 'Bypass'
                        '-File', $selected.Path
                    ) + ($extra -split '\s+' | Where-Object { $_ })
                    & powershell @argList
                } else {
                    & powershell -NoProfile -ExecutionPolicy Bypass -File $selected.Path
                }
                $code = $LASTEXITCODE
            } finally {
                Pop-Location
            }

            Write-Host ''
            if ($code -eq 0 -or $null -eq $code) {
                Write-Host ("OK: {0}" -f $selected.Name) -ForegroundColor Green
            } else {
                Write-Host ("FAILED: {0} (exit {1})" -f $selected.Name, $code) -ForegroundColor Red
            }

            if ($Once) {
                exit $(if ($null -eq $code) { 0 } else { $code })
            }

            Write-Host ''
            $null = Read-Host 'Press Enter to return to menu'
        }
        default {
            Write-Host 'Enter a number, or R / F / C / Q.' -ForegroundColor Yellow
        }
    }
}
