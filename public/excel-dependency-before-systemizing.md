---
title: pandasで複数Excelを取り込む際の重複・表記ゆれを入口で止める実装
tags:
  - Python
  - pandas
  - Openpyxl
  - SQLite
  - Excel
private: false
updated_at: '2026-12-03T09:00:16+09:00'
id: 08ad7080751de0311604
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
複数のExcelを手で転記・集計する業務を、Pythonで自動化するときの話です。読み込み時に表記ゆれと重複を検出し、問題があれば処理を止めて履歴に残す最小実装を紹介します。

## 背景

私は小売・サービス企業向けに、複数Excelの一括読み込み、形式の統一、重複チェック、自動集計、処理履歴を備えたデスクトップアプリを作ったことがあります。その案件の課題は、手作業の転記による入力ミスと重複処理でした。

ここで載せるコードは、その考え方を一般化した新規のサンプルです。案件の実コードではありません。

## 方針

私なら、次の三つを守ります。

- 読み込み時にすべて文字列として受け取り、自前で変換する
- 変換できない行が一つでもあれば、集計せずに止める
- 同じファイルや同じ伝票の二重処理は、履歴DBで弾く

止めるか警告で進めるかは業務次第です。ただ金額を扱う集計では、止めるほうが後悔が少ないと私は考えます。

## 前提

- Python 3系、pandas、openpyxl（`pip install pandas openpyxl`）
- 入力は列「日付」「店舗コード」「伝票番号」「金額」を持つxlsx
- 履歴の保存にはSQLite（標準ライブラリ）を使う

## 実装

```python:ingest.py
from __future__ import annotations
import hashlib
import re
import sqlite3
import sys
from datetime import date, datetime
from pathlib import Path

import pandas as pd

REQUIRED = ["日付", "店舗コード", "伝票番号", "金額"]
ERA_BASE = {"令和": 2018, "平成": 1988}
WAREKI = re.compile(r"^(令和|平成)(\d+|元)年(\d+)月(\d+)日$")


def parse_date(value: str) -> date:
    s = str(value).strip()
    m = WAREKI.match(s)
    if m:
        era, y, mo, d = m.groups()
        year = ERA_BASE[era] + (1 if y == "元" else int(y))
        return date(year, int(mo), int(d))
    for fmt in ("%Y/%m/%d", "%Y-%m-%d", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(s, fmt).date()
        except ValueError:
            continue
    raise ValueError(f"日付を解釈できません: {s}")


def parse_amount(value: str) -> int:
    s = str(value).replace(",", "").replace("円", "").strip()
    if not re.fullmatch(r"-?\d+", s):
        raise ValueError(f"金額を解釈できません: {value}")
    return int(s)


def load_file(path: Path) -> tuple[pd.DataFrame, list[str]]:
    df = pd.read_excel(path, dtype=str, engine="openpyxl")
    df.columns = [str(c).strip() for c in df.columns]
    missing = [c for c in REQUIRED if c not in df.columns]
    if missing:
        return df.iloc[0:0], [f"{path.name}: 列がありません {missing}"]
    errors, rows = [], []
    for i, r in df[REQUIRED].dropna(how="all").iterrows():
        line = i + 2  # ヘッダー行と1始まりの分
        try:
            rows.append({
                "日付": parse_date(r["日付"]),
                "店舗コード": str(r["店舗コード"]).strip(),
                "伝票番号": str(r["伝票番号"]).strip(),
                "金額": parse_amount(r["金額"]),
            })
        except (ValueError, TypeError) as e:
            errors.append(f"{path.name} {line}行目: {e}")
    return pd.DataFrame(rows), errors


def init_db(con: sqlite3.Connection) -> None:
    con.executescript("""
    CREATE TABLE IF NOT EXISTS runs(
      sha256 TEXT PRIMARY KEY, file_name TEXT, rows INTEGER,
      status TEXT, processed_at TEXT);
    CREATE TABLE IF NOT EXISTS records(
      shop TEXT, slip TEXT, day TEXT, amount INTEGER,
      PRIMARY KEY(shop, slip));
    """)


def main(folder: str, db_path: str = "history.db") -> int:
    con = sqlite3.connect(db_path)
    init_db(con)
    all_errors, frames, digests = [], [], {}
    for path in sorted(Path(folder).glob("*.xlsx")):
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if con.execute("SELECT 1 FROM runs WHERE sha256=?", (digest,)).fetchone():
            print(f"スキップ（処理済み）: {path.name}")
            continue
        df, errs = load_file(path)
        all_errors += errs
        frames.append(df)
        digests[digest] = (path.name, len(df))

    data = pd.concat(frames, ignore_index=True) if frames else pd.DataFrame(columns=REQUIRED)
    dup = data.duplicated(["店舗コード", "伝票番号"], keep="first")
    for _, r in data[dup].iterrows():
        all_errors.append(f"取り込み内で重複: {r['店舗コード']}/{r['伝票番号']}")
    for _, r in data.iterrows():
        if con.execute("SELECT 1 FROM records WHERE shop=? AND slip=?",
                       (r["店舗コード"], r["伝票番号"])).fetchone():
            all_errors.append(f"処理済みの伝票: {r['店舗コード']}/{r['伝票番号']}")

    now = datetime.now().isoformat(timespec="seconds")
    status = "stopped" if all_errors else "ok"
    with con:
        for d, (name, n) in digests.items():
            con.execute("INSERT INTO runs VALUES(?,?,?,?,?)", (d, name, n, status, now))
        if not all_errors:
            con.executemany(
                "INSERT INTO records VALUES(?,?,?,?)",
                [(r["店舗コード"], r["伝票番号"], r["日付"].isoformat(), r["金額"])
                 for _, r in data.iterrows()])
    if all_errors:
        print("\n".join(all_errors), file=sys.stderr)
        return 1
    summary = data.groupby("店舗コード", as_index=False)["金額"].sum()
    summary.to_excel("summary.xlsx", index=False, engine="openpyxl")
    print(f"完了: {len(data)}行")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
```

### 各部の役割

- `dtype=str`で読むと、先頭ゼロの店舗コードが数値化されない
- `parse_date`は和暦と数種のスラッシュ・ハイフン形式を受け付ける。それ以外は例外にする
- エラーは行番号つきで集め、最後にまとめて出す。担当者が直す場所を探せるようにするためである
- `runs`はファイルのSHA-256で二重実行を防ぎ、`records`の主キーで伝票の二重登録を防ぐ

## 動作確認

`python ingest.py ./input`を実行し、次を確かめます。

- 正常なファイルだけなら`summary.xlsx`ができ、終了コードは0になる
- 「令和4年1月5日」と「2022/1/5」が同じ日付に揃う
- 金額に「abc」を入れると、行番号つきで止まる
- 同じファイルを再実行すると、スキップされる

## 注意点

- 止まった実行でも`runs`に記録されるため、同じファイルを直さずに再実行するとスキップされる。直したファイルは中身が変わるのでハッシュも変わる。ただ、止まった実行を再試行可能にしたいなら、`status='ok'`のものだけをスキップ対象にする作りにする
- 和暦は令和と平成だけの簡易対応である。実データに昭和などが混じるなら、変換表を足す
- 重複判定のキーは業務で決める。ここでは店舗コードと伝票番号を仮定した
- 行ごとのSELECTは件数が多いと遅くなる。数万行以上なら、一括照会に変える

## まとめ

Excel自動化で効くのは、集計の計算よりも入口の検証です。私なら、文字列で読む、変換できなければ止める、履歴を残す、の三点を最初に固めます。そのうえで、止める条件を業務担当と合意しておくと運用が安定します。
