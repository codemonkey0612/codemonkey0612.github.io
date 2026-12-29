---
title: 引き継いだ古いサーバーの現状を読み取り専用で棚卸しするPythonスクリプト
tags:
  - Python
  - PHP
  - WordPress
  - Security
  - 運用
private: false
updated_at: '2026-12-29T09:00:15+09:00'
id: 193335e7d64794e5cd37
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
前任者のいないサーバーを渡されると、最初に「何が動いているのか」を調べる作業が発生します。手作業だと抜け漏れが出るので、PHP、OS、WordPressの状態を読み取り専用で集めて、サポート期限切れを自動で判定するスクリプトを作りました。本番に何も書き込まないので、引き継ぎ直後でも安心して実行できます。

## 前提

- Python 3.9以上（標準ライブラリのみ）
- 対象サーバーにSSHでログインできる
- WordPressを調べる場合はWP-CLIが入っている（なければその項目は飛ばす）
- PHPの期限は自分で`eol.json`に書く

期限の値は、スクリプトに埋め込まずファイルに分けます。理由は、期限が年ごとに変わるからです。値は[PHP公式のサポート対象バージョン一覧](https://www.php.net/supported-versions.php)で確認して書き写します。

```json:eol.json
{
  "php": {
    "8.2": "2026-12-31"
  }
}
```

ここに書いた日付は、上記ページの8.2系のセキュリティ修正期限です。載っていないバージョンは「不明」として扱い、自分で調べ直す対象にします。古い系統を一覧に足す場合も同じ公式ページで確認してください。

## スクリプト

```python:audit.py
import argparse
import datetime
import json
import re
import subprocess
import sys


def run(cmd):
    """コマンドを実行し、成功時のみ標準出力を返す。失敗は None。"""
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return None
    return r.stdout.strip() if r.returncode == 0 else None


def os_name():
    try:
        with open("/etc/os-release", encoding="utf-8") as f:
            m = re.search(r'^PRETTY_NAME="?(.*?)"?$', f.read(), re.M)
        return m.group(1) if m else None
    except OSError:
        return None


def check_php(eol_table, today):
    ver = run(["php", "-r", "echo PHP_VERSION;"])
    if ver is None:
        return {"version": None, "status": "php未検出"}
    series = ".".join(ver.split(".")[:2])
    limit = eol_table.get("php", {}).get(series)
    if limit is None:
        return {"version": ver, "status": "期限不明(要確認)"}
    expired = datetime.date.fromisoformat(limit) < today
    return {"version": ver, "eol": limit,
            "status": "期限切れ" if expired else "サポート内"}


def check_wp(path):
    core = run(["wp", "core", "version", "--path=" + path])
    if core is None:
        return None
    raw = run(["wp", "plugin", "list", "--format=json", "--path=" + path])
    plugins = json.loads(raw) if raw else []
    pending = [p["name"] for p in plugins if p.get("update") == "available"]
    return {"core": core, "plugins": len(plugins), "updates_pending": pending}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--eol", default="eol.json")
    ap.add_argument("--wp-path")
    args = ap.parse_args()

    with open(args.eol, encoding="utf-8") as f:
        eol_table = json.load(f)

    today = datetime.date.today()
    report = {"date": today.isoformat(), "os": os_name(),
              "php": check_php(eol_table, today)}
    if args.wp_path:
        report["wordpress"] = check_wp(args.wp_path)

    print(json.dumps(report, ensure_ascii=False, indent=2))

    bad = report["php"]["status"] != "サポート内"
    wp = report.get("wordpress")
    if wp and wp["updates_pending"]:
        bad = True
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
```

## 各部分の役割

- `run`は例外を握りつぶして`None`を返す。コマンドが無いサーバーでも止まらない
- `check_php`はバージョンを「8.2」のような系統にして、`eol.json`と突き合わせる
- `check_wp`は`wp plugin list --format=json`の`update`欄を見て、更新待ちのプラグイン名を集める
- 終了コードを0か1にしておくと、cronやCIにそのまま載せられる

書き込み系のコマンド（`update`など）は一切呼んでいません。この点が一番大事だと私は考えています。調査の段階で状態を変えると、原因の切り分けができなくなるからです。

## 実行と確認

```bash
python3 audit.py --eol eol.json --wp-path /var/www/html
echo $?
```

JSONでOS名、PHPのバージョンと判定、WordPress本体のバージョン、更新待ちプラグインが出ます。確認のため、`eol.json`の日付をわざと昨日にして実行してみてください。判定が「期限切れ」になり、終了コードが1になれば動作しています。

## 落とし穴

- WP-CLIをrootで動かすと警告が出る。私ならWebサーバーの実行ユーザーで実行する
- `php`コマンドラインのバージョンと、Webサーバーが使うPHPは別物のことがある。複数入っている環境では、Web側のバージョンも別途確かめる
- Linuxディストリビューションによっては、系統の表記が同じでも修正が個別に提供されることがある。「期限切れ」はあくまで調査の入口の判定にする
- WP-CLIが使えないサーバーは、管理画面で確認する

## 本番での使い方

私なら、このスクリプトの出力をそのまま現状調査の最初の成果物にします。その後、直す、延命する、作り直すの順に判断します。現状を数値と一覧で把握してから設計に入るほうが、手戻りが少ないと考えています。

更新する前には、必ずバックアップを取って、復元できることを確かめてください。

## まとめ

- 読み取り専用のスクリプトなら、引き継ぎ直後でも安全に実行できる
- 期限の値は`eol.json`に分け、公式ページを見て更新する
- 終了コードを使えば、定期実行や通知にも広げられる
- 判定は入口にすぎないので、最後は人が確認する
