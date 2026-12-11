---
title: pandasで複数Excelの表記ゆれを吸収し、二重集計を止める取り込み実装
tags:
  - Python
  - pandas
  - Excel
  - Openpyxl
private: false
updated_at: '2026-12-11T09:00:13+09:00'
id: 1f1887b7dd02becab288
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
店舗ごとに列名も日付の書き方も違うExcelを、pandasで一つの表にそろえる実装を紹介します。同じ伝票を二重に集計する事故を、取り込みの段階で止めることが狙いです。

## 背景

私は以前、複数のExcelから手作業で転記・集計していた業務を自動化する案件を、一人で担当しました。実装内容は、一括読み込み、形式の統一、重複チェック、自動集計、Excel帳票出力、処理履歴です。定型のデータ処理作業時間は約75%減りました。

この記事のコードは、その案件の実コードではありません。同種の課題に私ならこう書く、という一般的な例です。データも架空です。

## 前提

- Python 3系
- pandas
- openpyxl（`.xlsx`の読み書きに使う）

入力は、フォルダに置いた`.xlsx`ファイルです。列は「伝票番号・日付・店舗・金額」の4つとします。

## 方針

私が重視するのは次の三点です。

- 列名の違いは、別名の辞書で吸収する
- 変換できない値は、黙って捨てずに例外で止める
- 重複は消すだけでなく、必ず一覧に出す

## 実装

```python:merge_excel.py
from pathlib import Path
import pandas as pd

ALIASES = {
    "伝票番号": ["伝票番号", "伝票No", "伝票NO"],
    "日付": ["日付", "売上日"],
    "店舗": ["店舗", "店舗名"],
    "金額": ["金額", "売上金額"],
}
REQUIRED = list(ALIASES)


def rename_map(columns):
    reverse = {a: std for std, al in ALIASES.items() for a in al}
    return {c: reverse[str(c).strip()]
            for c in columns if str(c).strip() in reverse}


def load_one(path: Path) -> pd.DataFrame:
    df = pd.read_excel(path, dtype=str)
    df = df.rename(columns=rename_map(df.columns))
    missing = [c for c in REQUIRED if c not in df.columns]
    if missing:
        raise ValueError(f"{path.name}: 列が見つかりません {missing}")
    df = df[REQUIRED].copy()
    df["伝票番号"] = df["伝票番号"].str.strip()
    df["日付"] = pd.to_datetime(
        df["日付"], format="mixed", errors="raise"
    ).dt.date
    df["金額"] = pd.to_numeric(
        df["金額"].str.replace(",", "", regex=False), errors="raise"
    )
    df["元ファイル"] = path.name
    return df


def merge(folder: str):
    frames = [load_one(p) for p in sorted(Path(folder).glob("*.xlsx"))]
    all_df = pd.concat(frames, ignore_index=True)
    is_dup = all_df.duplicated("伝票番号", keep=False)
    first = ~all_df.duplicated("伝票番号")
    clean = all_df[~is_dup | first].reset_index(drop=True)
    return clean, all_df[is_dup]


if __name__ == "__main__":
    clean, dups = merge("in")
    with pd.ExcelWriter("out.xlsx", engine="openpyxl") as w:
        clean.to_excel(w, sheet_name="集計元", index=False)
        dups.to_excel(w, sheet_name="重複候補", index=False)
```

### 各部分の説明

- `dtype=str`で全列を文字列として読む。先頭ゼロの伝票番号が数値に化けるのを防げる。
- `rename_map`が、列名の表記ゆれを標準名に直す。新しい書き方が出たら、辞書に足すだけである。
- 必須列が欠けたら、ファイル名つきの例外で止める。
- 日付と金額は`errors="raise"`にする。変換できない値は、ここで気づける。日付は`format="mixed"`で、書き方が混在しても読めるようにしている。
- `duplicated(..., keep=False)`で、重複した伝票を全件拾う。集計には最初の1件だけを残し、全件は「重複候補」シートに出す。

## 動作確認

架空の2ファイルで試します。片方は「伝票No・売上日・売上金額」、もう片方は「伝票番号・日付・金額」の列名で、日付は`2026/1/5`と`2026-01-06`が混在します。伝票A2は両方に入れます。

この想定では、集計元はA1・A2・A3の3件になり、重複候補にはA2が2行出ます。列名も日付の形式も、標準の形にそろいます。

### 正しい結果の見本でテストする

本番では、確認済みの1か月分の集計結果を見本にします。私ならpytestで比較します。

```python:test_merge.py
import pandas as pd
from merge_excel import merge


def test_matches_verified_month():
    clean, _ = merge("fixtures/2026-01")
    expected = pd.read_excel("fixtures/2026-01_expected.xlsx")
    assert clean["金額"].sum() == expected["金額"].sum()
    assert len(clean) == len(expected)
```

まず合計と件数だけを比べるのが手軽です。慣れたら`pandas.testing.assert_frame_equal`で全体を比べます。

## 落とし穴

- 重複判定のキーが伝票番号だけで足りるかは、業務で決まる。店舗をまたいで番号が被る運用なら、キーに店舗を加える。
- 重複を自動で消す際、金額が違う同番号は消してはいけない。私なら、金額が食い違う行は別シートに分け、人が見る運用にする。
- 結合セルや見出し行が複数ある帳票は、`read_excel`の`header`や`skiprows`の調整が必要である。ファイルの種類ごとに設定を持たせるのが安全である。
- 和暦表記は`to_datetime`では読めない。出てきたら専用の変換関数を足す。

## まとめ

- 列名は別名辞書で、値は例外つきの変換で、表記ゆれを入口で止める。
- 重複は消すだけでなく、一覧として必ず出力する。
- 確認済みの1か月分を見本にして、テストで回し続けると安心である。

この形にしておくと、新しい書き方のExcelが来ても、辞書の追加とテストの追加で対応できます。
