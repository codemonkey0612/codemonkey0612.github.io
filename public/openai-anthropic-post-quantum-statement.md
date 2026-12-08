---
title: Pythonで自社ホストのTLS設定と証明書期限を一括棚卸しするCSV出力スクリプト
tags:
  - Python
  - TLS
  - Security
  - 暗号
private: false
updated_at: '2026-12-08T09:00:17+09:00'
id: d28f44393c70277f9abd
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
暗号方式の移行が話題になるたびに、「うちはどこで何を使っているのか」と聞かれて答えに詰まるチームは少なくありません。この記事では、ホスト一覧からTLSのバージョン、暗号スイート、証明書の鍵種別、署名ハッシュ、期限をCSVにまとめるスクリプトを作ります。移行計画の前提になる棚卸しを、数十行で自動化することが目的です。

## 前提環境

- Python 3.10 以上
- cryptography 42 以上（`not_valid_after_utc` を使うため）
- 対象は 443 番ポートなど、通常のTLSで待ち受けているホスト

```bash
pip install "cryptography>=42"
```

## 何を集めるか

私なら、まず次の5項目を取ります。

- ネゴシエートされたTLSバージョン
- 暗号スイート名
- 証明書の公開鍵の種別（RSAのビット長、楕円曲線名など）
- 証明書の署名ハッシュ
- 有効期限と残り日数

暗号の移行は、多くの場合ライブラリやOSの更新、そして証明書の入れ替えで進みます。そのため「何がどこにあるか」と「いつ切れるか」の一覧が最初の土台になります。

## スクリプト

```python:tls_inventory.py
import csv
import socket
import ssl
import sys
from datetime import datetime, timezone

from cryptography import x509
from cryptography.hazmat.primitives.asymmetric import ec, rsa

FIELDS = ["host", "port", "tls", "cipher", "key", "sig_hash",
          "not_after", "days_left", "error"]


def key_label(key):
    if isinstance(key, rsa.RSAPublicKey):
        return f"RSA-{key.key_size}"
    if isinstance(key, ec.EllipticCurvePublicKey):
        return f"EC-{key.curve.name}"
    return type(key).__name__


def inspect(host, port=443, timeout=5):
    row = {"host": host, "port": port}
    ctx = ssl.create_default_context()
    try:
        with socket.create_connection((host, port), timeout=timeout) as sock:
            with ctx.wrap_socket(sock, server_hostname=host) as tls:
                der = tls.getpeercert(binary_form=True)
                row["tls"] = tls.version()
                row["cipher"] = tls.cipher()[0]
        cert = x509.load_der_x509_certificate(der)
        row["key"] = key_label(cert.public_key())
        h = cert.signature_hash_algorithm
        row["sig_hash"] = h.name if h else "none"
        not_after = cert.not_valid_after_utc
        row["not_after"] = not_after.date().isoformat()
        row["days_left"] = (not_after - datetime.now(timezone.utc)).days
    except Exception as e:
        row["error"] = f"{type(e).__name__}: {e}"
    return row


def parse(line):
    line = line.strip()
    if ":" in line:
        host, port = line.rsplit(":", 1)
        return host, int(port)
    return line, 443


def main(path):
    writer = csv.DictWriter(sys.stdout, fieldnames=FIELDS)
    writer.writeheader()
    with open(path, encoding="utf-8") as f:
        for line in f:
            if not line.strip() or line.startswith("#"):
                continue
            host, port = parse(line)
            writer.writerow(inspect(host, port))


if __name__ == "__main__":
    main(sys.argv[1])
```

ホスト一覧は1行1ホストのテキストです。

```text:hosts.txt
# 自社が管理するホストだけを書く
example.com
internal.example.com:8443
```

実行します。

```bash
python tls_inventory.py hosts.txt > inventory.csv
```

## コードの要点

### 検証付きで接続している

`ssl.create_default_context()` は証明書の検証とホスト名の確認を有効にします。期限切れや不一致の証明書は例外になり、`error` 列に理由が残ります。棚卸しでは、この失敗行こそ最優先で見る対象です。

### 失敗しても止まらない

ホストごとに `try` で囲み、例外を行に書き込んで次へ進みます。数百ホストを流す場合に、1件の接続エラーで全体が止まるのを避けるためです。

### 署名ハッシュは None になりうる

Ed25519 などの証明書では `signature_hash_algorithm` が `None` を返します。そのため `"none"` と明示しています。

## 動作の確認

- 自分が管理する検証用ホストを1つ入れて、CSVの各列が埋まるかを確認する
- 存在しないホスト名を1行足して、`error` 列に `gaierror` 系の内容が入るかを確認する
- ブラウザで表示した証明書の有効期限と `not_after` が一致するかを確認する

## 落とし穴

- 外部のホストを無断でスキャンしてはならない。自社または契約上確認できる範囲だけに限る
- 1つのIPに複数の証明書がある場合、SNIで返る証明書しか取れない。`server_hostname` にサービスのホスト名を入れる理由はここにある
- この方法で見えるのはサーバー証明書とネゴシエート結果である。ライブラリ内部の署名アルゴリズムや、保存データの暗号化は別に調べる必要がある
- クライアントのPython側の `ssl` が対応する範囲で結果が変わる。サーバーが提供する全方式の一覧ではない

## 本番での運用

私なら、このスクリプトを週1回のスケジュール実行にして、`days_left` が一定値を下回った行だけを通知します。閾値は証明書の更新手順にかかる日数から逆算して決めます。CSVはリポジトリや共有ストレージに日付付きで残し、差分を見られるようにします。

認証やトークン署名の棚卸しは、このスクリプトでは取れません。一般に処理が一か所に集約されているほど見直しは楽になります。コード側は `grep` で暗号関連のライブラリ呼び出しを洗い出し、別の表に足すのが現実的です。

## まとめ

- TLSの現状は、標準ライブラリと `cryptography` だけで棚卸しできる
- 検証付き接続にして、失敗行を最優先で確認する
- 定期実行と差分管理にすると、移行計画の土台として使える
- ログイン署名や保存データの暗号は別途調べる
