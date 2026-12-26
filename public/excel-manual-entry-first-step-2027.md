---
title: 列名バラバラのExcelをpandasで統合し、重複集計と再処理を防ぐ実装
tags:
  - Python
  - pandas
  - Openpyxl
  - Excel
  - SQLite
private: false
updated_at: '2026-12-26T09:00:17+09:00'
id: d694dc46dd5c38ec6961
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
複数のExcelを集計する自動化で一番壊れやすいのは、集計ロジックではなく「取り込み」です。列名の揺れ、金額の表記、同じファイルの二重投入で数字がずれます。この記事では、pandasとSQLiteでその3点を止める最小構成を、動くコードで示します。

## 背景

私は過去に、小売・サービス企業向けの業務自動化デスクトップアプリを一人で開発しました。複数Excelからの手作業の転記・集計が課題で、一括読み込み、形式の統一、重複チェック、自動集計、Excel帳票出力、処理履歴を実装しました。定型のデータ処理作業時間は約75%削減できました。

使った技術はPython、PySide、SQLite、Pandas、OpenPyXLなどです。以下のコードはその案件のコードではありません。同じ種類の問題に私ならこう取り組む、という例として新しく書いたものです。

## 前提

- Python 3.10以上
- pandasとopenpyxlをインストール済み
- 入力は `.xlsx` で、1行目が見出しの1シート構成

## 設計の方針

私なら次の3つを必ず入れます。

- 列名の別名辞書で、標準の列名に寄せる
- 型を変換できない行は、行番号つきで止める
- ファイルのハッシュを履歴に残し、同じファイルを二度処理しない

「黙って直す」より「止めて場所を示す」ほうが、現場では信頼されます。金額が空欄の行を0円として集計すると、誰も気づけないからです。

## 実装

```python:main.py
import hashlib
import sqlite3
import sys
from pathlib import Path

import pandas as pd

ALIASES = {
    "date": ["日付", "売上日", "年月日"],
    "store": ["店舗", "店舗名", "拠点"],
    "item": ["商品", "商品名", "品名"],
    "amount": ["金額", "売上", "売上金額"],
}
REQUIRED = list(ALIASES)


def normalize_columns(df: pd.DataFrame, name: str) -> pd.DataFrame:
    df = df.rename(columns=lambda c: str(c).strip().replace("\u3000", ""))
    mapping = {}
    for std, names in ALIASES.items():
        hit = [c for c in df.columns if c in names]
        if len(hit) != 1:
            raise ValueError(f"{name}: 列「{std}」を特定できません（候補 {names}）")
        mapping[hit[0]] = std
    return df.rename(columns=mapping)[REQUIRED]


def clean(df: pd.DataFrame, name: str) -> pd.DataFrame:
    df = df.copy()
    df["date"] = pd.to_datetime(df["date"], errors="coerce")
    df["amount"] = pd.to_numeric(
        df["amount"].astype(str).str.replace(r"[,円¥\s]", "", regex=True),
        errors="coerce",
    )
    for col in ("store", "item"):
        df[col] = df[col].astype(str).str.strip()
    bad = df[df["date"].isna() | df["amount"].isna()]
    if not bad.empty:
        rows = (bad.index + 2).tolist()
        raise ValueError(f"{name}: 日付か金額が不正な行 {rows}")
    return df


def file_hash(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main(src: str, out: str) -> None:
    con = sqlite3.connect("history.db")
    con.execute(
        "CREATE TABLE IF NOT EXISTS processed("
        "sha256 TEXT PRIMARY KEY, name TEXT, at TEXT DEFAULT CURRENT_TIMESTAMP)"
    )
    frames = []
    for path in sorted(Path(src).glob("*.xlsx")):
        h = file_hash(path)
        if con.execute("SELECT 1 FROM processed WHERE sha256=?", (h,)).fetchone():
            print(f"skip（処理済み）: {path.name}")
            continue
        df = clean(normalize_columns(pd.read_excel(path), path.name), path.name)
        frames.append(df)
        con.execute("INSERT INTO processed(sha256, name) VALUES (?, ?)", (h, path.name))
    if not frames:
        print("新しいファイルはありません")
        return
    all_df = pd.concat(frames, ignore_index=True)
    key = ["date", "store", "item", "amount"]
    dup = all_df[all_df.duplicated(key, keep="first")]
    uniq = all_df.drop_duplicates(key, keep="first")
    summary = uniq.groupby(["store", uniq["date"].dt.strftime("%Y-%m")])["amount"].sum()
    summary = summary.rename_axis(["store", "month"]).reset_index()
    with pd.ExcelWriter(out, engine="openpyxl") as w:
        summary.to_excel(w, sheet_name="集計", index=False)
        uniq.to_excel(w, sheet_name="明細", index=False)
        dup.to_excel(w, sheet_name="重複候補", index=False)
    con.commit()
    print(f"出力: {out} 明細{len(uniq)}件 重複{len(dup)}件")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
```

### 各部分の役割

- `normalize_columns`：全角スペースや前後の空白を除いたうえで、別名辞書から標準列名へ寄せる。候補が0個でも2個でも止める
- `clean`：日付と金額を変換する。「1,000円」のような表記を数値にし、変換できない行は元ファイルの行番号で報告する
- `file_hash`：ファイル名ではなく中身で同一性を判定する。名前を変えた再投入も検出できる
- `processed` テーブル：処理済みファイルの履歴。`commit` は出力が成功した後にだけ呼ぶ
- 重複は削除せず、別シート「重複候補」に出す。消すかどうかは人が判断する

## 動作確認

別名の列名を持つ2ファイルを `in/` に置きます。たとえば `a.xlsx` に同じ行を2行、`b.xlsx` に別店舗の1行を入れます。

```bash
python main.py in out.xlsx
python main.py in out.xlsx
```

このたとえのデータでは、全体が3行で、重複キーが一致する行が1行あります。そのため1回目は「明細2件 重複1件」と出力されるはずです。2回目は `commit` が1回目の出力後に呼ばれているため、両ファイルが `skip` になります。続けて「新しいファイルはありません」と表示されます。

## 落とし穴

- 重複キーが粗いと、実在する同額の別取引も重複扱いになる。だから削除せず「候補」として出す
- 途中のファイルでエラーになると、全体が未コミットで終わる。履歴だけ進む事故を避けるための挙動である
- Excelの日付がシリアル値や文字列で混在すると、`to_datetime` の結果が崩れることがある。実データで必ず試す
- 見出し行が2行目以降にある書式は、`pd.read_excel(header=...)` の調整が別途必要になる
- 同じ内容で保存し直したファイルは、ハッシュが変わり再処理される。重複シートで気づける運用にしておく

## 本番で私ならこうする

業務で使うなら、エラーはログではなく画面に業務の言葉で出します。出力のシート構成は、現場が使い慣れた帳票に合わせます。別名辞書はコードに埋め込まず、設定ファイルに出して担当者が追記できるようにします。書式が変わるたびに開発者を呼ぶ構成は、保守で行き詰まります。

## まとめ

- 列名は別名辞書で寄せ、特定できなければ止める
- 変換できない行は、行番号つきで止める
- 重複は消さずに候補として出し、ファイルの二重投入はハッシュで防ぐ

集計そのものより、入口の検証を固めるほうが自動化は長持ちします。
