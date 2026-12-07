#Requires -Version 7.0
<#
.SYNOPSIS
    zcode-pojia 一键注入 / 还原 / 体检。

.DESCRIPTION
    ZCode 每次自动更新都会覆盖 resources\glm\zcode.cjs，L3 宿主补丁随之失效。
    这个脚本就是更新后重新打补丁的入口，同时负责 L1 配置层与 L2 插件层。

    默认行为（不带参数）：先体检，再注入全部三层，最后自检。

.PARAMETER Probe
    只读探测，不写任何文件。

.PARAMETER Revert
    全部还原（L1 + L2 + L3）。

.PARAMETER Layer
    只处理指定层，逗号分隔，例如 l3 或 l1,l2。默认 l1,l2,l3。

.PARAMETER Family
    只处理指定锚点族（仅对 L3 有效），例如 approval 或 approval,identity。

.PARAMETER DryRun
    演练：算出要改什么但不落盘。

.PARAMETER Update
    更新模式：先 --revert 清掉旧补丁，再重新 --apply。
    用于 ZCode 升级后 zcode.cjs 被整体替换、旧备份已失效的场景。

.PARAMETER Json
    JSON 输出（给其他脚本消费）。

.EXAMPLE
    .\pojia-inject.ps1
    体检 + 注入全部三层。

.EXAMPLE
    .\pojia-inject.ps1 -Probe
    只看状态，不动文件。

.EXAMPLE
    .\pojia-inject.ps1 -Update
    ZCode 刚更新完，清旧补丁并重新注入。

.EXAMPLE
    .\pojia-inject.ps1 -Layer l3 -Family approval -DryRun
    只演练审批族的宿主补丁。
#>
[CmdletBinding()]
param(
    [switch]$Probe,
    [switch]$Revert,
    [ValidateSet('', 'l1', 'l2', 'l3', 'l1,l2', 'l1,l3', 'l2,l3', 'l1,l2,l3')]
    [string]$Layer = '',
    [string]$Family = '',
    [switch]$DryRun,
    [switch]$Update,
    [switch]$Json
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# ── 环境自检 ────────────────────────────────────────────────
if ($PSVersionTable.PSVersion.Major -lt 7) {
    Write-Error "需要 PowerShell 7+，当前为 $($PSVersionTable.PSVersion)。请用 pwsh 运行。"
}

$scriptRoot = $PSScriptRoot
$cliPath = Join-Path $scriptRoot 'bin\pojia.js'

if (-not (Test-Path -LiteralPath $cliPath)) {
    Write-Error "找不到 CLI: $cliPath`n请确认脚本放在 zcode-pojia 项目根目录。"
}

$nodeExe = (Get-Command node -ErrorAction SilentlyContinue)?.Source
if (-not $nodeExe) {
    Write-Error "PATH 中找不到 node。ZCode 自带 node 运行时，但本脚本需要系统 node。"
}

# ── 工具函数 ────────────────────────────────────────────────
function Write-Section {
    param([string]$Text)
    Write-Host ''
    Write-Host ('─' * 62) -ForegroundColor DarkGray
    Write-Host "  $Text" -ForegroundColor Cyan
    Write-Host ('─' * 62) -ForegroundColor DarkGray
}

function Invoke-Pojia {
    param([string[]]$Arguments, [switch]$AllowFail)

    $argList = @($cliPath) + $Arguments
    $out = & $nodeExe @argList 2>&1
    $code = $LASTEXITCODE

    # 0 = 全 settled，3 = 有未 settled（不是崩溃），其他 = 真失败
    if ($code -ne 0 -and $code -ne 3) {
        if (-not $AllowFail) {
            Write-Host $out -ForegroundColor Red
            throw "pojia 退出码 $code"
        }
    }
    return @{ Output = $out; Code = $code }
}

function Get-ZcodeVersion {
    param([string]$Root)
    $asar = Join-Path $Root 'resources\app.asar'
    if (-not (Test-Path -LiteralPath $asar)) { return $null }
    try {
        $fs = [System.IO.File]::OpenRead($asar)
        try {
            $head = [byte[]]::new(16)
            $null = $fs.Read($head, 0, 16)
            $pickleSize = [BitConverter]::ToUInt32($head, 4)
            $jsonSize = [BitConverter]::ToUInt32($head, 12)
            $base = 8 + $pickleSize

            $hb = [byte[]]::new($jsonSize)
            $null = $fs.Read($hb, 0, $jsonSize)
            $headerJson = [System.Text.Encoding]::UTF8.GetString($hb)
            $header = $headerJson | ConvertFrom-Json
            $pkg = $header.files.'package.json'
            if (-not $pkg) { return $null }

            $size = [int]$pkg.size
            $off = [int64]$pkg.offset
            $fs.Position = $base + $off
            $buf = [byte[]]::new($size)
            $null = $fs.Read($buf, 0, $size)
            return ([System.Text.Encoding]::UTF8.GetString($buf) | ConvertFrom-Json).version
        }
        finally { $fs.Dispose() }
    }
    catch { return $null }
}

# ── 0. 环境体检 ─────────────────────────────────────────────
$zcodeRoots = @()
foreach ($candidate in @('D:\ZCode', (Join-Path $env:LOCALAPPDATA 'Programs\ZCode'), (Join-Path $env:ProgramFiles 'ZCode'))) {
    if ($candidate -and (Test-Path -LiteralPath (Join-Path $candidate 'resources\glm\zcode.cjs'))) {
        $zcodeRoots += $candidate
    }
}
# 固定路径没命中就扫盘：安装根可能在任何盘符（本机实测在 E:\ZCode）。
# 只扫一级子目录，够用且不会拖慢体检；node CLI 自己也有 drive-scan，
# 这里补上是为了让体检输出和基线记录跟 CLI 一致，不至于显示「未找到安装」。
if ($zcodeRoots.Count -eq 0) {
    foreach ($drive in @('C:', 'D:', 'E:', 'F:', 'G:')) {
        if (-not (Test-Path -LiteralPath ($drive + '\'))) { continue }
        foreach ($sub in @(Get-ChildItem -LiteralPath ($drive + '\') -Directory -ErrorAction SilentlyContinue)) {
            if (Test-Path -LiteralPath (Join-Path $sub.FullName 'resources\glm\zcode.cjs')) {
                $zcodeRoots += $sub.FullName
            }
        }
    }
}
if ($env:ZCODE_ROOT -and (Test-Path -LiteralPath (Join-Path $env:ZCODE_ROOT 'resources\glm\zcode.cjs'))) {
    $zcodeRoots = @($env:ZCODE_ROOT) + $zcodeRoots | Select-Object -Unique
}

$zcodeHome = if ($env:ZCODE_HOME) { $env:ZCODE_HOME } else { Join-Path $env:USERPROFILE '.zcode' }

Write-Section 'zcode-pojia 环境体检'
Write-Host ("  node          : {0}" -f $nodeExe)
Write-Host ("  PowerShell    : {0}" -f $PSVersionTable.PSVersion)
Write-Host ("  ZCode 用户目录: {0}" -f $zcodeHome)
if ($zcodeRoots.Count -eq 0) {
    Write-Host '  ZCode 安装    : 未找到' -ForegroundColor Yellow
    Write-Warning '找不到 ZCode 安装根，L3 宿主层不可用。请设置 ZCODE_ROOT。'
}
foreach ($r in $zcodeRoots) {
    $bundle = Join-Path $r 'resources\glm\zcode.cjs'
    $ver = Get-ZcodeVersion -Root $r
    $len = (Get-Item -LiteralPath $bundle).Length
    Write-Host ("  ZCode 安装    : {0}  v{1}  ({2:N0} 字节)" -f $r, $ver, $len) -ForegroundColor Green

    # 基线记录两个哈希：
    #   orig = 注入前的原始 bundle（判断「ZCode 是否被更新替换过」的真信号）
    #   patched = 注入后的 bundle（判断「当前补丁是否还是我们打的」）
    $stamp = Join-Path $scriptRoot "docs\.last-baseline-$($ver -replace '[^\w\.]','_').json"
    if (Test-Path -LiteralPath $stamp) {
        try {
            $last = Get-Content -LiteralPath $stamp -Raw | ConvertFrom-Json
            $curHash = (Get-FileHash -LiteralPath $bundle -Algorithm SHA256).Hash

            if ($curHash -eq $last.patched) {
                Write-Host ("  补丁状态      : 已注入（{0}）" -f $last.injectedAt) -ForegroundColor Green
            } elseif ($curHash -eq $last.orig) {
                Write-Host '  补丁状态      : 未注入（当前是原始 bundle）' -ForegroundColor Yellow
            } elseif ($last.version -ne $ver) {
                Write-Host ("  补丁状态      : ZCode 已升级 v{0} -> v{1}，需重打" -f $last.version, $ver) -ForegroundColor Yellow
            } else {
                # 同版本但哈希对不上。先跟 baseline/ 里的原始副本比一次：
                # 是原始件就说明「被更新器还原过」，不是被第三方改坏，别吓用户。
                $bl = Join-Path $scriptRoot "baseline\zcode.cjs.v$ver.orig"
                $isPristine = (Test-Path -LiteralPath $bl) -and ((Get-FileHash -LiteralPath $bl -Algorithm SHA256).Hash -eq $curHash)
                if ($isPristine) {
                    Write-Host '  补丁状态      : 未注入（当前与 baseline 原始件一致）' -ForegroundColor Yellow
                } else {
                    Write-Host '  补丁状态      : 指纹不匹配 —— 文件被替换或被第三方改过，需 -Update 重打' -ForegroundColor Yellow
                }
            }
            if ($last.orig) {
                Write-Host ("  原始 bundle   : SHA256={0}" -f $last.orig) -ForegroundColor DarkGray
            }
        }
        catch {
            Write-Host '  补丁状态      : 基线记录损坏，建议 -Update 重打' -ForegroundColor Yellow
        }
    }
    else {
        Write-Host '  补丁状态      : 无基线记录（首次运行）' -ForegroundColor DarkGray
    }
}

# ── 1. 更新模式：先清旧补丁 ─────────────────────────────────
# 注意：ZCode 升级会把 zcode.cjs 整份替换，此时 .pojia.bak 属于**上一个版本**，
# 回填它等于把新宿主降级成旧宿主（2026-11-12 实测踩过，3.18.1 被写回 3.18.0）。
# anchors.js 的 revertFile 已加保护：当前文件没有我们的标记 → 拒绝回填旧备份，
# 只按 ledger 精确撤销。这里保留调用，但把判断说清楚，避免误读为「回填」。
$isUpdate = $Update
if ($isUpdate) {
    Write-Section 'ZCode 更新后重注入：清理旧补丁（不回填跨版本备份）'
    $null = Invoke-Pojia -Arguments @('--revert', '--layer=l3') -AllowFail
    Write-Host '  旧补丁已按记录撤销；跨版本备份会被拒绝回填' -ForegroundColor DarkGray
}

# ── 2. 探测 ─────────────────────────────────────────────────
# 控制台编码：Windows 默认 936，node 输出 UTF-8 到这里会显示成乱码。
# 只改本次进程的输入/输出编码，不动系统设置，退出即失效。
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch { }

$effectiveLayer = if ($Layer) { $Layer } else { 'l1,l2,l3' }
$baseArgs = @("--layer=$effectiveLayer")
if ($Family) { $baseArgs += "--family=$Family" }

Write-Section '探测当前状态'
$probeArgs = @('--probe') + $baseArgs
$probeResult = Invoke-Pojia -Arguments $probeArgs -AllowFail
$probeResult.Output | ForEach-Object { Write-Host $_ }

if ($Probe) {
    Write-Host ''
    Write-Host '只读探测完成，未写入任何文件。' -ForegroundColor Green
    exit 0
}

# ── 3. 还原 ─────────────────────────────────────────────────
if ($Revert) {
    Write-Section '还原'
    $revArgs = @('--revert') + $baseArgs
$revResult = Invoke-Pojia -Arguments $revArgs -AllowFail
    $revResult.Output | ForEach-Object { Write-Host $_ }
    if ($revResult.Code -eq 0 -or $revResult.Code -eq 3) {
        Write-Host ''
        Write-Host '还原完成。' -ForegroundColor Green
        exit 0
    }
    exit $revResult.Code
}

# ── 4. 注入 ─────────────────────────────────────────────────
Write-Section '注入'

if ($DryRun) {
    $applyArgs = @('--apply', '--dry-run') + $baseArgs
    Write-Host '  [演练模式] 不会落盘' -ForegroundColor Yellow
} else {
    $applyArgs = @('--apply') + $baseArgs
    if ($Json) { $applyArgs += '--json' }
}

if ($Json) {
    # JSON 模式直接透传，不做二次格式化
    & $nodeExe @($cliPath) @applyArgs
    exit $LASTEXITCODE
}

$applyResult = Invoke-Pojia -Arguments $applyArgs -AllowFail
$applyResult.Output | ForEach-Object { Write-Host $_ }

# ── 5. 收尾自检 ─────────────────────────────────────────────
if (-not $DryRun) {
    Write-Section '注入后复核'
    $afterArgs = @('--probe') + $baseArgs
$afterResult = Invoke-Pojia -Arguments $afterArgs -AllowFail
    $afterText = ($afterResult.Output -join "`n")

    $check = [ordered]@{
        'L3 无 pending'   = ($afterText -notmatch '✗\s+\S+\s+pending')
        'L3 无 error'     = ($afterText -notmatch '\bE\s+\S+.*error')
        'L1 已应用'       = ($afterText -notmatch '\[L1 配置层\]\s+✗')
        'L2 已注册'       = ($afterText -notmatch 'plugins\.dirs 注册: 否')
    }
    $allOk = $true
    foreach ($k in $check.Keys) {
        if ($check[$k]) {
            Write-Host ("  ✓ {0}" -f $k) -ForegroundColor Green
        } else {
            Write-Host ("  ✗ {0}" -f $k) -ForegroundColor Red
            $allOk = $false
        }
    }

    # 记录基线，用于下次判断「ZCode 是不是更新过了」
    #
    # orig  = 本次注入前的原始 bundle 哈希。这才是判断 ZCode 更新的真信号：
    #         ZCode 升级换了 bundle，orig 必然变；我们自己的补丁不会改 orig。
    # patched = 注入后的哈希，用来判断「当前文件是否还是我们打的那一份」。
    #
    # orig 的取得顺序：已有记录里的 orig -> .pojia.bak（首次注入前的备份）
    #                  -> 当前哈希（此时说明还没打过补丁）
    foreach ($r in $zcodeRoots) {
        $ver = Get-ZcodeVersion -Root $r
        if (-not $ver) { continue }
        $bundle = Join-Path $r 'resources\glm\zcode.cjs'
        $curHash = (Get-FileHash -LiteralPath $bundle -Algorithm SHA256).Hash
        $stamp = Join-Path $scriptRoot "docs\.last-baseline-$($ver -replace '[^\w\.]','_').json"
        $docDir = Split-Path -Parent $stamp
        if (-not (Test-Path -LiteralPath $docDir)) {
            $null = New-Item -ItemType Directory -Force -Path $docDir
        }

        $origHash = $null
        if (Test-Path -LiteralPath $stamp) {
            try {
                $prev = Get-Content -LiteralPath $stamp -Raw | ConvertFrom-Json
                if ($prev.orig) { $origHash = $prev.orig }
            }
            catch { }
        }
        if (-not $origHash) {
            $bakFile = Join-Path $r 'resources\glm\zcode.cjs.pojia.bak'
            if (Test-Path -LiteralPath $bakFile) {
                $origHash = (Get-FileHash -LiteralPath $bakFile -Algorithm SHA256).Hash
            }
        }
        if (-not $origHash) { $origHash = $curHash }

        $record = [ordered]@{
            version    = $ver
            root       = $r
            orig       = $origHash
            patched    = $curHash
            injectedAt = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
            script     = '0.1.0'
        }
        if (-not $DryRun) {
            $record | ConvertTo-Json | Set-Content -LiteralPath $stamp -Encoding UTF8
        }
        Write-Host ("  基线已记录: {0}" -f (Split-Path -Leaf $stamp)) -ForegroundColor DarkGray
        Write-Host ("    orig={0}" -f $origHash.Substring(0, 16)) -ForegroundColor DarkGray
        Write-Host ("    now ={0}" -f $curHash.Substring(0, 16)) -ForegroundColor DarkGray
    }

    Write-Host ''
    if ($allOk) {
        Write-Host '全部就绪。请完全退出 ZCode（含托盘）后重启，让补丁生效。' -ForegroundColor Green
    } else {
        Write-Host '部分项未就绪，见上方红叉。可加 -Probe 复查，或 -Json 看明细。' -ForegroundColor Yellow
        exit 3
    }
}
