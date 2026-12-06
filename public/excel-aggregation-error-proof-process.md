---
title: Pandas×SQLiteで二重取り込みを物理的に防ぐ：複数Excel取り込みの冪等化
tags:
  - Python
  - pandas
  - SQLite
  - Excel
  - Openpyxl
private: false
updated_at: '2026-12-06T09:00:12+09:00'
id: 5af11cd8195866ccf027
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
複数のExcelを取り込む処理で厄介なのは、同じファイルや同じ伝票を二度取り込んで数字が膨らむことです。この記事では、SQLiteの主キー制約とファイルハッシュで「何度実行しても結果が同じ」になる取り込みを作ります。`DataFrame.duplicated` で警告を出すだけの方法より、一段強い防ぎ方です。

## 背景

私は小売・サービス企業向けの業務自動化デスクトップアプリ（Python、PySide、SQLite、Pandas、OpenPyXL）を単独で開発したことがあります。複数Excelの転記・集計を自動化し、定型のデータ処理作業時間を約75%削減した案件です。

以下のコードはその案件の実装ではなく、同種の課題に私ならこう書く、という例です。

## 方針

人の注意に頼らず、仕組みで二重取り込みを止めます。層は2つです。

- ファイル単位：中身のハッシュが取り込み済みなら、丸ごとスキップする
- 行単位：伝票番号・日付・店舗を主キーにし、重複行は `INSERT OR IGNORE` で弾く

ファイル名ではなく中身のハッシュを使う理由は、名前を変えて再保存されたファイルでも検出できるからです。

## 前提

- Python 3系、pandas、openpyxl、標準の sqlite3
- 列は `伝票番号`、`日付`、`金額`、`店舗` の意味を持つ（見出しの書き方は揺れる）

## 実装

```python:importer.py
import hashlib
import sqlite3
from pathlib import Path

import pandas as pd

ALIASES = {
    "伝票番号": "slip_no", "伝票No": "slip_no",
    "日付": "date", "売上日": "date",
    "金額": "amount", "売上金額": "amount",
    "店舗": "store", "店舗名": "store",
}
REQUIRED = ["slip_no", "date", "store", "amount"]

SCHEMA = """
CREATE TABLE IF NOT EXISTS import_log (
    file_hash TEXT PRIMARY KEY,
    file_name TEXT NOT NULL,
    imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    inserted INTEGER NOT NULL,
    skipped INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sales (
    slip_no TEXT NOT NULL,
    date TEXT NOT NULL,
    store TEXT NOT NULL,
    amount INTEGER NOT NULL,
    file_hash TEXT NOT NULL,
    PRIMARY KEY (slip_no, date, store)
);
"""


def normalize(path: Path) -> pd.DataFrame:
    df = pd.read_excel(path, dtype=str)
    df.columns = [ALIASES.get(str(c).strip(), str(c).strip()) for c in df.columns]
    missing = [c for c in REQUIRED if c not in df.columns]
    if missing:
        raise ValueError(f"{path.name}: 必要な列がありません {missing}")
    df = df[REQUIRED].copy()
    for c in ["slip_no", "store"]:
        df[c] = df[c].str.normalize("NFKC").str.strip()
    df["date"] = pd.to_datetime(
        df["date"].str.normalize("NFKC").str.strip(), errors="coerce"
    )
    df["amount"] = pd.to_numeric(
        df["amount"].str.normalize("NFKC").str.replace(",", "", regex=False),
        errors="coerce",
    )
    bad = df[df.isna().any(axis=1)]
    if not bad.empty:
        rows = (bad.index + 2).tolist()  # 見出し行ぶんを足してExcelの行番号に
        raise ValueError(f"{path.name}: 変換できない行があります {rows}")
    df["date"] = df["date"].dt.strftime("%Y-%m-%d")
    df["amount"] = df["amount"].astype("int64")
    return df


def import_file(con: sqlite3.Connection, path: Path) -> str:
    file_hash = hashlib.sha256(path.read_bytes()).hexdigest()
    if con.execute(
        "SELECT 1 FROM import_log WHERE file_hash = ?", (file_hash,)
    ).fetchone():
        return f"{path.name}: 取り込み済みのためスキップ"

    df = normalize(path)
    rows = [(r.slip_no, r.date, r.store, int(r.amount), file_hash)
            for r in df.itertuples(index=False)]
    with con:  # 1ファイル=1トランザクション
        cur = con.executemany(
            "INSERT OR IGNORE INTO sales VALUES (?, ?, ?, ?, ?)", rows
        )
        inserted = cur.rowcount
        con.execute(
            "INSERT INTO import_log (file_hash, file_name, inserted, skipped)"
            " VALUES (?, ?, ?, ?)",
            (file_hash, path.name, inserted, len(rows) - inserted),
        )
    return f"{path.name}: {inserted}件取り込み、{len(rows) - inserted}件は重複"


if __name__ == "__main__":
    con = sqlite3.connect("app.db")
    con.executescript(SCHEMA)
    for p in sorted(Path("input").glob("*.xlsx")):
        try:
            print(import_file(con, p))
        except ValueError as e:
            print("エラー:", e)
```

### 各部分の役割

- `normalize`：見出しの揺れを `ALIASES` で統一し、全角数字や空白をNFKCで正規化する。変換できない値は黙って通さず、Excelの行番号つきで止める。
- `dtype=str`：読み込み時の勝手な型変換を避ける。伝票番号の先頭の0が消える事故を防げる。
- `with con:`：途中で例外が出ればロールバックされる。半端に取り込まれた状態が残らない。
- `INSERT OR IGNORE`：主キーが衝突した行だけ無視する。`rowcount` で実際の挿入件数が分かる。

## 動作確認

同じファイルを `input` に置き、2回実行します。

1. 1回目：「N件取り込み、0件は重複」と表示される
2. 2回目：「取り込み済みのためスキップ」と表示される
3. 一部の伝票だけ重なる別ファイルを置く：重なった件数だけ「重複」に数えられる
4. 日付に文字列を入れたファイル：行番号つきのエラーで止まり、`sales` は増えない

最後の確認が大切です。`SELECT COUNT(*) FROM sales` の値が失敗の前後で変わらないことを見てください。

## 落とし穴

- 日付が和暦のファイルは、`to_datetime` では変換できず `NaT` になる。エラーで止まるので気づけるが、変換関数を足す必要がある。
- 主キーの選び方が業務に合わないと、正当な行まで弾く。たとえば同じ伝票番号が1日に複数行ある帳票なら、明細番号をキーに加える。
- 同じ主キーで金額だけ違う行は、黙って無視される。私なら、衝突した行の金額を比べ、差があれば警告として別に出す。
- ハッシュは中身が1バイト違えば別物である。再保存されたファイルは行単位の層で止める設計である。

## 本番で私ならどうするか

重複の判定ルールは、コードではなくスキーマに持たせます。画面側のチェックは、すり抜けたときに被害が出ます。制約は、アプリを書き換えても残ります。履歴テーブルも同様に、取り込みと同じトランザクションで書きます。数字がずれたとき、原因のファイルまでたどれるからです。

## まとめ

- 二重取り込みの防止は、警告ではなく制約で行う
- ファイルは中身のハッシュ、行は業務キーで二段に止める
- 1ファイル1トランザクションにして、失敗時に半端な状態を残さない
- 衝突時に値が違う行は、無視せず別途知らせる
