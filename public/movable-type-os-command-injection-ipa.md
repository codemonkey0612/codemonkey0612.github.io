---
title: Movable TypeのmtーwizardをPythonで棚卸しする：自社環境の露出確認とログ点検
tags:
  - Python
  - Security
  - MovableType
  - CMS
private: false
updated_at: '2026-12-05T09:00:19+09:00'
id: 55bee3f2ad74bc81946e
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
Movable Typeのmt-wizard.cgiに関する脆弱性が公開されました。複数のサイトを預かっていると、「どのホストでこのCGIが外から届くのか」を手で確かめるのは大変です。この記事では、自分が管理するホストだけを対象に、露出の確認とログを点検する小さなスクリプトを作ります。

## 前提：何が公開されたか

[JVN#73624238](https://jvn.jp/jp/JVN73624238/)によると、mt-wizard.cgiに細工したリクエストを送られると、任意のOSコマンドを実行される可能性があります。同ページには、開発者が攻撃をすでに確認しているとの記載もあります。

対策方法には、開発者の情報をもとに最新版へ更新することが挙げられています。あわせて、mt-wizard.cgiを削除する対策も示されています。対象バージョンや修正版は、[IPAの注意喚起](https://www.ipa.go.jp/security/security-alert/2026/20261201-jvn.html)と開発元の案内で確認してください。

私は更新が最優先だと考えます。ただ、更新前後に「いま外から見えているか」「過去に触られた形跡があるか」を機械的に確認できると、報告の根拠になります。

### 環境

- Python 3.9以上（標準ライブラリのみ）
- 対象は自分が管理するホストに限る
- Apache系またはnginx系のアクセスログ（combined形式）

攻撃用のリクエストは一切送りません。GETでステータスコードを見るだけです。他人のサイトに対して実行しないでください。

## 手順1：露出を確認する

mt-wizard.cgiは、MTの設置ディレクトリ直下に置かれるのが一般的です。ただし、設置パスは環境ごとに違います。そこでホストとパスの組を設定ファイルに書きます。

```text:targets.txt
https://www.example.com/cgi-bin/mt/mt-wizard.cgi
https://blog.example.com/mt/mt-wizard.cgi
```

```python:check_exposure.py
import sys
import urllib.error
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def probe(url: str) -> str:
    opener = urllib.request.build_opener(NoRedirect)
    req = urllib.request.Request(url, method="GET",
                                 headers={"User-Agent": "self-audit/1.0"})
    try:
        with opener.open(req, timeout=10) as res:
            return str(res.status)
    except urllib.error.HTTPError as e:
        return str(e.code)
    except Exception as e:
        return f"ERR:{type(e).__name__}"


def main(path: str) -> None:
    with open(path, encoding="utf-8") as f:
        urls = [l.strip() for l in f if l.strip() and not l.startswith("#")]
    for url in urls:
        code = probe(url)
        flag = "要確認" if code.startswith("2") else "-"
        print(f"{code}\t{flag}\t{url}")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "targets.txt")
```

リダイレクトは追わないようにしています。ログイン画面へ転送されるだけの環境を、200と取り違えないためです。

実行は次のとおりです。

```bash
python3 check_exposure.py targets.txt
```

### 結果の読み方

- 2xx：外から届く状態であり、要確認として扱う
- 403や404：このパスでは届かない。別の場所に残っていないかは、手順3で見る
- 3xx：転送先を人の目で確認する
- ERR：到達できない。名前解決やTLSの問題の可能性がある

2xxでも、実際にCGIが動いているとは限りません。何でも200を返す設定のサイトもあるためです。そのため、このスクリプトの結果は「疑い」として扱い、断定には使いません。

## 手順2：アクセスログを点検する

次に、過去のアクセスにmt-wizard.cgiへの記録がないかを数えます。

```python:scan_logs.py
import gzip
import re
import sys
from collections import Counter

LINE = re.compile(
    r'^(?P<ip>\S+) \S+ \S+ \[(?P<ts>[^\]]+)\] '
    r'"(?P<method>\S+) (?P<path>\S+)[^"]*" (?P<status>\d{3})'
)


def open_log(p: str):
    if p.endswith(".gz"):
        return gzip.open(p, "rt", encoding="utf-8", errors="replace")
    return open(p, encoding="utf-8", errors="replace")


def main(paths: list[str]) -> None:
    hits = Counter()
    for p in paths:
        with open_log(p) as f:
            for line in f:
                m = LINE.match(line)
                if m and "mt-wizard.cgi" in m["path"]:
                    hits[(m["ip"], m["method"], m["status"])] += 1
                    print(m["ts"], m["ip"], m["method"], m["status"], m["path"][:120])
    print("--- 集計（IP, メソッド, ステータス）---")
    for (ip, method, status), n in hits.most_common():
        print(n, ip, method, status)


if __name__ == "__main__":
    main(sys.argv[1:])
```

```bash
python3 scan_logs.py /var/log/nginx/access.log* /var/log/apache2/access.log*
```

見るポイントは次のとおりです。

- POSTや長いクエリ文字列がないか
- 同じIPからの繰り返しがないか
- 2xxが返っているか

パスは120文字で切って表示しています。ログに不審な文字列が含まれていても、端末にそのまま出さないためです。

## 手順3：ディスク上の残存を確認する

ログに出ないパスにも、ファイルが残っていることがあります。サーバー上では次のように探します。

```bash
find /var/www /home -name 'mt-wizard.cgi' -type f 2>/dev/null
```

見つかったら、バージョンと削除の可否を確認します。JVNは削除を対策の一つとして挙げていますが、環境によって影響は違います。私なら、バックアップを取り、開発元の案内を確認してから行います。

## 本番で私ならこうする

- 更新を先に行い、このスクリプトは更新後の再確認に使う
- ログに疑わしい記録があれば、自力で片付けず、侵入された前提で調査に切り替える
- 更新前のバックアップは、いつ取った控えかを必ず記録する
- 結果はTSVのまま、チケットに貼って残す

一般に、侵入後に取った控えは汚れている可能性があります。復元元の日付は、更新と同じ重さで見ます。

## 落とし穴

- ステータスが404でも安全とは言えない。WAFやパス制限で隠れているだけの場合がある
- ログのローテーションで、古い記録が消えている場合がある
- リバースプロキシの背後では、IPがプロキシのものに見える。X-Forwarded-Forを持つ形式に合わせて正規表現を直す
- CDNのキャッシュが、実際のオリジンの状態と違う応答を返すことがある

## まとめ

- mt-wizard.cgiの露出は、GETのステータスだけで一次確認できる
- ログ点検は、POSTや繰り返しアクセスに絞ると効率的である
- スクリプトは補助であり、更新と保守担当の確認が本筋である
- 最新の対象バージョンは、必ずIPAとJVN、開発元の案内で確認する
