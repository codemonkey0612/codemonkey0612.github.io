---
title: 引き継ぎ前のWebシステムを標準ライブラリだけで棚卸しするPython監査スクリプト
tags:
  - Python
  - セキュリティ
  - TLS
  - PHP
  - 運用
private: false
ignorePublish: true
zenn: off-zenn/inherited-system-handover-checklist.md
status: failed
---

<!-- autopilot: not posted to Qiita, these checks still failed:
- fact-check (computed, contradicted): 「Python標準ライブラリだけで書いた約70行の監査スクリプト」 — 掲載コードは空行を含めて約75行、空行を除くと約65行で、約70行は概ね妥当です。ただし数えた行数で多少前後します。 Fix: 「約70行」のままで問題ありませんが、気になるなら「70行前後」とします。
-->

担当者が去ったWebシステムを引き継ぐとき、最初に「証明書はいつ切れるか」「どのバージョンで動いているか」を外から確認したくなります。この記事では、Python標準ライブラリだけで書いた約70行の監査スクリプトを紹介します。サーバーに入れなくても、期限切れの芽を一覧にできます。

## 想定する環境

- Python 3.9以上（外部ライブラリは不要）
- 対象は公開されているHTTPSのサイト
- 自分が管理を任されたドメインだけに実行する

外部から見える情報だけを使うので、ログイン情報がなくても動きます。その代わり、見えない情報（OSの版、DBの状態、バックアップ）は分かりません。この限界は最後に触れます。

## 何を確認するか

- TLS証明書の残り日数
- 名前解決（A/AAAAレコード）の結果
- レスポンスヘッダーのServerとX-Powered-By
- ヘッダーから読めたPHPの版と、手元の期限表との照合

期限表は自分で用意します。サポート期限は変わるので、スクリプトに埋め込まず、公式のサポート一覧を見て`eol.json`に書く方式にしました。

## 実装

```json:eol.json
{
  "php": {
    "8.2": "YYYY-MM-DD"
  }
}
```

日付は公式の一覧で確認した値に置き換えます。日付として読めない値は「未確認」と表示します。

```python:audit.py
import datetime as dt
import json
import socket
import ssl
import sys
import urllib.request


def tls_days_left(host, port=443):
    ctx = ssl.create_default_context()
    with socket.create_connection((host, port), timeout=10) as s:
        with ctx.wrap_socket(s, server_hostname=host) as t:
            cert = t.getpeercert()
    exp = dt.datetime.fromtimestamp(
        ssl.cert_time_to_seconds(cert["notAfter"]), dt.timezone.utc
    )
    return (exp - dt.datetime.now(dt.timezone.utc)).days


def addresses(host):
    infos = socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)
    return sorted({i[4][0] for i in infos})


def head(host):
    req = urllib.request.Request(f"https://{host}/", method="HEAD")
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return dict(r.headers)
    except urllib.error.HTTPError as e:
        return dict(e.headers)


def php_status(powered_by, eol):
    if not powered_by.startswith("PHP/"):
        return "PHPの記載なし"
    branch = ".".join(powered_by[4:].split(".")[:2])
    raw = eol.get("php", {}).get(branch)
    try:
        limit = dt.date.fromisoformat(raw)
    except (TypeError, ValueError):
        return f"PHP {branch}: 期限表に未記入（未確認）"
    left = (limit - dt.date.today()).days
    return f"PHP {branch}: 期限まで{left}日"


def main(host, eol_path="eol.json"):
    with open(eol_path, encoding="utf-8") as f:
        eol = json.load(f)
    h = head(host)
    report = {
        "host": host,
        "tls_days_left": tls_days_left(host),
        "addresses": addresses(host),
        "server": h.get("Server", "-"),
        "php": php_status(h.get("X-Powered-By", ""), eol),
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main(sys.argv[1])
```

### コードの要点

- `tls_days_left`は証明書の`notAfter`を読み、残り日数を返す。検証に失敗すれば例外で落ちるので、それ自体が異常の合図になる
- `head`はHEADリクエストだけを送る。404や403でもヘッダーは読みたいので`HTTPError`から取り出す
- `php_status`は`X-Powered-By`の「PHP/8.2.x」から系統だけを抜き、期限表と照合する

## 動作確認

```bash
python audit.py example.com
```

出力はJSONです。`tls_days_left`が30を切っていたら、更新の担当と手段を最優先で調べます。複数ドメインはシェルのループで回し、結果をファイルに残します。

## 落とし穴

- `X-Powered-By`は設定で消せる。ヘッダーが空でも「PHPではない」とは言えない
- ヘッダーの版は実態とずれる場合がある。パッケージ側で修正が反映された版は、版番号が古いままのことがある
- CDNやプロキシの前段で証明書を確認している場合、実際のサーバーの証明書とは別物になる
- 他人のサイトへの実行は避ける。許可のない相手へのアクセスはトラブルのもとになる

## 私ならこうする

この種の確認は、一度きりにせず定期実行にします。私なら週1回のcronかCIのスケジュール実行にして、残り日数が閾値を切ったら通知します。証明書は、止まるまで誰も気づかない代表例だからです。

## まとめ

- 外から見える情報だけでも、証明書とバージョンの危険信号は拾える
- 期限表はコードに埋め込まず、公式で確認した値を別ファイルに置く
- ヘッダー由来の情報は断定に使わず、サーバー内の確認の手がかりにする
- 定期実行にして初めて、引き継ぎ後の事故予防になる
