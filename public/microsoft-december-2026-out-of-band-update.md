---
title: PowerShellでIISサーバーのKB適用漏れと再起動待ちを一括検出する
tags:
  - PowerShell
  - IIS
  - WindowsServer
  - Security
private: false
updated_at: '2026-12-17T09:00:16+09:00'
id: 25732015e9bde06543cc
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
月例更新に加えて定例外更新が出る月は、「更新済み」の報告だけでは適用漏れを見抜けません。この記事では、複数のIISサーバーに対して必要なKBの有無と再起動待ちを一括で洗い出すPowerShellスクリプトを紹介します。目的は、確認作業を手作業のスクリーンショット集めから、再実行できるCSVに置き換えることです。

## 前提と考え方

- Windows PowerShell 5.1 以降
- 対象サーバーにPowerShellリモーティング（WinRM）で接続できること
- 実行ユーザーが対象サーバーの管理者権限を持つこと

必要なKB番号は、スクリプトに埋め込まず引数で渡します。理由は、月ごとに対象が変わるからです。KB番号はMicrosoftの[Security Update Guide](https://msrc.microsoft.com/update-guide)で、対象CVEと製品ごとに確認してください。

私なら、次の三点を一度に見ます。

- W3SVC（IISのサービス）が存在するか
- 必要なKBが入っているか
- 再起動が済んでいるか

更新は入っても、再起動前は修正が効いていないことがあります。ここを見落とすと「適用済み」の記録だけが残ります。

## スクリプト

```powershell:Check-IisPatch.ps1
param(
    [Parameter(Mandatory)][string[]]$Servers,
    [Parameter(Mandatory)][string[]]$RequiredKB,
    [string]$OutCsv = ".\patch-check.csv"
)

$block = {
    param($kbs)

    $iis  = Get-Service -Name W3SVC -ErrorAction SilentlyContinue
    $hot  = Get-HotFix
    $boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime

    $cbs = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending'
    $wu  = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired'
    $pending = (Test-Path $cbs) -or (Test-Path $wu)

    $missing = @()
    $notBooted = @()
    foreach ($kb in $kbs) {
        $id = $kb.ToUpper()
        $h = $hot | Where-Object { $_.HotFixID -eq $id } | Select-Object -First 1
        if (-not $h) { $missing += $id; continue }
        if ($h.InstalledOn -and $boot.Date -lt $h.InstalledOn.Date) {
            $notBooted += $id
        }
    }

    [pscustomobject]@{
        IisInstalled  = [bool]$iis
        IisStatus     = if ($iis) { $iis.Status.ToString() } else { "-" }
        Missing       = ($missing -join ",")
        NotRebooted   = ($notBooted -join ",")
        RebootPending = $pending
        LastBoot      = $boot
    }
}

$results = Invoke-Command -ComputerName $Servers -ScriptBlock $block `
    -ArgumentList (,$RequiredKB) -ErrorAction SilentlyContinue `
    -ErrorVariable remoteErrors

$ok = $results | Select-Object @{n="Server";e={$_.PSComputerName}},
    IisInstalled, IisStatus, Missing, NotRebooted, RebootPending, LastBoot

$ng = $remoteErrors | ForEach-Object {
    [pscustomobject]@{
        Server = $_.TargetObject; IisInstalled = "UNREACHABLE"
        IisStatus = ""; Missing = ""; NotRebooted = ""
        RebootPending = ""; LastBoot = ""
    }
}

@($ok) + @($ng) | Export-Csv -Path $OutCsv -NoTypeInformation -Encoding UTF8
@($ok) + @($ng) | Format-Table -AutoSize
```

## 各部分の説明

- `$block` はリモート側で動く処理である。ローカル変数は渡らないので、KB一覧は `-ArgumentList` で渡す。
- `(,$RequiredKB)` と書くのは、配列を一つの引数として渡すためである。カンマを付けないと配列が展開され、先頭のKBしか届かない。
- `Get-HotFix` で入っているKBを取り、無いものを `Missing` に入れる。
- `LastBootUpTime` より後に入ったKBは `NotRebooted` に入れる。`InstalledOn` は日付単位なので、同じ日なら見逃す近似である。
- 2つのレジストリキーで、再起動待ちの状態を見る。
- 接続できなかったサーバーも、行として残す。確認できていないサーバーを黙って除外しないためである。

## 実行例

KB番号は例です。実際の番号に置き換えてください。

```powershell
.\Check-IisPatch.ps1 `
  -Servers web01,web02,app01 `
  -RequiredKB KB0000001,KB0000002 `
  -OutCsv .\2026-12-check.csv
```

## 動作確認の方法

まず、わざと存在しないKBを渡してみます。`Missing` に出れば、検出ロジックは動いています。次に、更新直後で再起動前のテスト機に対して実行します。`RebootPending` が True になるはずです。

## 落とし穴

### Get-HotFix は万能ではありません

`Get-HotFix` は Win32_QuickFixEngineering を使います。.NET Framework の更新など、一覧に出ない更新があります。その場合は次のコマンドでパッケージ一覧を見る方法もあります。

```powershell
dism /online /get-packages /format:table
```

KBが出ないことを「未適用」と断定せず、出ない製品は別の確認手段を併用するのが安全です。

### IisInstalled が False でも安心とは限りません

IISを使わないサーバーでも、別の製品の更新は必要です。このスクリプトはIIS向けの棚卸しの入口であり、全製品の確認ではありません。

### 認証と権限

WinRM が閉じているサーバーは UNREACHABLE になります。私なら、その行を最優先で人に確認させます。ファイアウォール設定を勝手に開けるのは避けます。

## 本番での運用方針

- 結果のCSVは日付つきで保管する。「いつ、どのサーバーが、どの状態だったか」の記録になる。
- 定期実行は、スケジューラで月例の翌日と定例外の公開日に回す。
- 適用前の侵入有無は、このスクリプトでは分からない。IISのログ確認は別作業として切り分ける。

## まとめ

- KB番号は引数で渡し、月ごとに使い回せる形にする。
- 見るのは、KBの有無と再起動の2点である。
- 到達不能なサーバーも結果に残し、確認漏れを可視化する。
- `Get-HotFix` の限界を知ったうえで、補助手段を持つ。

KB番号と対象製品は、必ずMicrosoftの公式情報で確認してから実行してください。
