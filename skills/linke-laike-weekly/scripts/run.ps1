[CmdletBinding()]
param([ValidateSet('Check','Run')][string]$Mode='Check')

$ErrorActionPreference='Stop'
$root=(Get-Item -LiteralPath $PSScriptRoot).Parent.Parent.Parent.FullName
$electron=Join-Path $root 'node_modules\electron\dist\electron.exe'
$entry=Join-Path $PSScriptRoot 'account.mjs'
$python=if ($env:WEEKLY_PYTHON) { $env:WEEKLY_PYTHON } else { 'python' }

function Invoke-WeeklyStage {
    param([string]$Action,[string]$Label,[string]$Kind)
    $params=@($Action)
    if ($Label) { $params+=$Label }
    if ($Kind) { $params+=$Kind }
    & $electron $entry @params | ForEach-Object { Write-Host $_ }
    if ($LASTEXITCODE -ne 0) { throw "未完成 $Action $Label $Kind，请核对本周回执" }
}

function Invoke-WeeklyExports {
    param($Roster,[switch]$Supplement)
    $failed=@()
    foreach ($platform in @('linke','laike')) {
        if ($Supplement -and $platform -ne 'linke') { continue }
        foreach ($label in $Roster.$platform) {
            $kinds=if ($Supplement) { 'goods' }
                elseif ($platform -eq 'linke') { 'detail','cooperation' }
                elseif ($label -eq '汇通百达') { 'aigc','regions' }
                else { 'aigc','product' }
            foreach ($kind in $kinds) {
                try { Invoke-WeeklyStage export $label $kind }
                catch { $failed+="$label $kind"; Write-Warning $_.Exception.Message }
            }
        }
    }
    if ($failed.Count) { throw "本阶段未收齐，停止后续写入。待核实 $($failed -join '、')" }
}

Push-Location -LiteralPath $root
$lock=$null
try {
    if (-not (Test-Path -LiteralPath 'desktop\weekly\worker.py')) { throw '请从项目目录调用此脚本' }
    $raw=& $python -B -X utf8 (Join-Path $PSScriptRoot 'friday.py')
    if ($LASTEXITCODE -ne 0) { throw '统计周计算失败' }
    $plan=$raw -join [Environment]::NewLine | ConvertFrom-Json
    $dir=$plan.directory
    Write-Host $plan.detail $plan.aigc $plan.product
    if ($Mode -eq 'Check') {
        Invoke-WeeklyStage inventory
        Invoke-WeeklyStage check
        return
    }
    $today=[DateTime]::UtcNow.AddHours(8).ToString('yyyy-MM-dd')
    if ($today -ne $plan.snapshot) { throw '仅允许北京时间周五正式执行' }
    [void][IO.Directory]::CreateDirectory($dir)
    $lock=[IO.File]::Open((Join-Path $dir 'run.lock'),'OpenOrCreate','ReadWrite','None')
    if (Test-Path -LiteralPath "$dir\published.json") {
        Invoke-WeeklyStage sync verify
        return
    }
    if (Test-Path -LiteralPath "$dir\publication.json") { throw '已开始发布，先核对发布记录及本批回执，禁止另起发布' }
    Invoke-WeeklyStage sync init
    $roster=Get-Content -LiteralPath "$dir\accounts.json" -Encoding utf8 -Raw | ConvertFrom-Json
    if (-not (Test-Path -LiteralPath "$dir\verified.json")) {
        Invoke-WeeklyExports $roster
        Invoke-WeeklyStage sync plan
        $product=Join-Path $dir 'product-table.json'
        if (-not (Test-Path -LiteralPath $product) -or -not (Get-Content -LiteralPath $product -Encoding utf8 -Raw | ConvertFrom-Json).complete) {
            Invoke-WeeklyStage sync create
        }
        Invoke-WeeklyExports $roster -Supplement
        Invoke-WeeklyStage sync fill
    }
    Invoke-WeeklyStage sync publish
    Invoke-WeeklyStage sync verify
} finally {
    if ($lock) { $lock.Dispose() }
    Pop-Location
}
