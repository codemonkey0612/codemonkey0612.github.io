---
title: pandasとSQLiteで複数Excelの二重集計を防ぐ取り込み設計と実装例
tags:
  - Python
  - pandas
  - Openpyxl
  - SQLite
  - Excel
private: false
updated_at: '2026-12-19T09:00:17+09:00'
id: 11df1f80ea044f936ae4
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
複数のExcelを束ねて集計する処理では、列名のゆれと同じ行の二重取り込みが事故のもとになります。この記事では、pandasとSQLiteで「正規化→不正行の隔離→重複判定→履歴保存→帳票出力」を一本にした実装を示します。

## 背景

私は小売・サービス企業向けに、複数Excelの転記・集計を自動化するデスクトップアプリを一人で開発しました（2021年5月〜2022年2月）。実装したのは、一括読み込み、形式の統一、重複チェック、自動集計、Excel帳票出力、処理履歴です。スタックはPython、PySide、SQLite、Pandas、OpenPyXLで、定型処理の作業時間は約75%減りました。

以下のコードは、その案件の中身ではありません。同じ種類の問題を解くために、私なら書く、という最小構成の例です。列名や項目は、たとえば売上明細を想定した仮のものです。

## 前提

- Python 3系、pandas、openpyxl、標準のsqlite3を使う
- 入力は同じ種類の明細を持つ複数の.xlsxとする
- 画面は扱わず、まずコマンドで動く核を作る

## 設計の方針

1. 読み込みはすべて文字列で行い、型変換は自分で行う
2. 列名のゆれは辞書で吸収し、必須列が欠けたらファイル単位で止める
3. 変換できない行は捨てずに別出力にする
4. 重複判定のキーを決め、SQLiteの主キーに任せる
5. 取り込み結果をファイル別に履歴へ残す

重複判定をSQLiteの主キー制約に任せるのがポイントです。メモリ上の比較だけだと、前月に取り込んだ行との重複を検出できません。

## 実装

```python:import_sales.py
import sqlite3
import sys
import unicodedata
from pathlib import Path

import pandas as pd

COLUMN_MAP = {
    "日付": "date", "売上日": "date",
    "店舗": "store", "店舗名": "store",
    "商品コード": "sku",
    "金額": "amount", "売上": "amount",
}
REQUIRED = ["date", "store", "sku", "amount"]


def load_one(path: Path) -> pd.DataFrame:
    df = pd.read_excel(path, dtype=str, engine="openpyxl")
    df.columns = [
        COLUMN_MAP.get(unicodedata.normalize("NFKC", str(c)).strip(), c)
        for c in df.columns
    ]
    missing = [c for c in REQUIRED if c not in df.columns]
    if missing:
        raise ValueError(f"{path.name}: 必須列がありません {missing}")
    df = df[REQUIRED].copy()
    for c in REQUIRED:
        df[c] = df[c].str.normalize("NFKC").str.strip()
    df["source_file"] = path.name
    return df


def clean(df: pd.DataFrame):
    out = df.copy()
    out["amount_num"] = pd.to_numeric(
        out["amount"].str.replace(",", "", regex=False), errors="coerce"
    )
    out["date_val"] = pd.to_datetime(out["date"], errors="coerce")
    bad = (
        out["amount_num"].isna()
        | out["date_val"].isna()
        | out["store"].isna()
        | out["sku"].isna()
    )
    rejects = df[bad]
    ok = out[~bad].copy()
    ok["date"] = ok["date_val"].dt.strftime("%Y-%m-%d")
    ok["amount"] = ok["amount_num"].astype("int64")
    ok = ok.drop_duplicates(subset=["date", "store", "sku", "amount"])
    return ok[REQUIRED + ["source_file"]], rejects


def init_db(con: sqlite3.Connection) -> None:
    con.executescript(
        """
        CREATE TABLE IF NOT EXISTS sales (
            date TEXT, store TEXT, sku TEXT, amount INTEGER,
            source_file TEXT,
            PRIMARY KEY (date, store, sku, amount)
        );
        CREATE TABLE IF NOT EXISTS import_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source_file TEXT, read_rows INTEGER,
            inserted INTEGER, rejected INTEGER,
            imported_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        """
    )


def main(folder: str, db: str = "sales.db", report: str = "report.xlsx"):
    con = sqlite3.connect(db)
    init_db(con)
    all_rejects = []
    for path in sorted(Path(folder).glob("*.xlsx")):
        try:
            raw = load_one(path)
        except ValueError as e:
            print("スキップ:", e)
            continue
        ok, rejects = clean(raw)
        before = con.total_changes
        with con:
            con.executemany(
                "INSERT OR IGNORE INTO sales VALUES (?,?,?,?,?)",
                ok.itertuples(index=False, name=None),
            )
            inserted = con.total_changes - before
            con.execute(
                "INSERT INTO import_log (source_file, read_rows, inserted, rejected)"
                " VALUES (?,?,?,?)",
                (path.name, len(raw), inserted, len(rejects)),
            )
        all_rejects.append(rejects.assign(source_file=path.name))
        print(f"{path.name}: 読込{len(raw)} 追加{inserted} 不正{len(rejects)}")

    df = pd.read_sql("SELECT * FROM sales", con)
    summary = df.pivot_table(
        index="store", columns="date", values="amount",
        aggfunc="sum", fill_value=0,
    )
    with pd.ExcelWriter(report, engine="openpyxl") as w:
        summary.to_excel(w, sheet_name="集計")
        pd.concat(all_rejects or [pd.DataFrame()]).to_excel(
            w, sheet_name="要確認", index=False
        )
        pd.read_sql("SELECT * FROM import_log", con).to_excel(
            w, sheet_name="履歴", index=False
        )
    con.close()


if __name__ == "__main__":
    main(*sys.argv[1:])
```

実行は `python import_sales.py ./input` です。

### 各部分の役割

- `load_one`：全列を文字列で読み、列名を英名に揃える。必須列が欠けたらそのファイルだけ止める
- `clean`：NFKCで全角半角を揃え、金額と日付を変換する。変換できない行は捨てず `rejects` に回す
- `sales` の主キー：日付・店舗・商品コード・金額の組が同じ行を `INSERT OR IGNORE` で弾く
- `inserted`：`total_changes` の差分で、実際に追加された件数を数える
- 出力：集計、要確認、履歴の3シートを1つのExcelにまとめる

## 動作確認

同じフォルダで2回実行してください。

- 1回目：各ファイルの追加件数が読込件数に近い値になる
- 2回目：追加が0件になり、履歴シートに2行ずつ残る

次に、金額列へ「abc」を入れた行を作ります。その行が集計に入らず、要確認シートに出れば成功です。

## 落とし穴

- 主キーに金額まで入れると、金額だけ修正された再提出が別行になる。業務上の一意キー（伝票番号など）があるなら、それを使うほうが安全である
- 同日・同店舗・同商品・同額の正当な2件も、この例では1件に潰れる。私ならキー設計を現場に確認してから決める
- 「▲1,000」のような表記は `to_numeric` で変換できず、要確認に出る。黙って0にするより、見えるほうがよいと私は考える
- Excelの日付が数値のまま渡る場合がある。実データで必ず試すこと
- 金額の計算はプログラムで行い、判断が曖昧な行だけを人が見る形が、運用では安定する

## まとめ

- 読み込みは文字列、変換は自分で行い、失敗行は隔離する
- 重複の判定は、メモリ上ではなくDBの主キーに任せる
- 履歴を残すと、二重取り込みの原因を後から追える
- 一意キーの設計は、コードより先に現場と決めておく
