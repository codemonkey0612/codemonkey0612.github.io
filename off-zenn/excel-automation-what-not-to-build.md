---
title: 月次の集計ミスをなくしたい：定型のデータ処理時間を約75%減らした案件から考える、私なら決める「やらないこと」
emoji: 🧮
type: tech
topics:
  - python
  - pandas
  - pyside
  - excel
published: true
published_at: 2026-12-02 09:00
---

## 要点

複数のExcelから手で転記する月次作業を、デスクトップアプリで置き換えた案件があります。定型のデータ処理作業時間は約75%減りました。この記事は、その案件の事実と、そこから私が整理した設計判断をまとめたものです。業務ツールを内製したい方や、ITに詳しくない担当者向けの画面を作る方が対象です。

先にお断りします。案件の事実は「何を実装し、どんな結果になったか」までです。それ以外の「どう進めたか」は、私ならこうするという助言として書きます。コードも、たとえばの列名を使った説明用の例です。

## 最初の状況：手作業転記が生む二つの事故

小売・サービス企業向けの案件です。期間は2021年5月から2022年2月、体制は3名でした。内訳はエンジニア1名（私）と業務担当2名です。私は業務分析、要件定義、UI設計、データ処理、テスト、導入支援までを一人で担当しました。

課題は次のとおりです。

- 複数のExcelから、手作業で転記と集計をしていた
- 時間がかかっていた
- 入力ミスと重複処理が起きていた

この二つの事故は、人の注意力では防げません。転記が手作業である限り、ファイルが増えるほど確率は上がります。私なら、作業の速さよりも、ミスが入り込む場所の多さに最初に注目します。

## 検討したこと：マクロや既存ツールではなく専用アプリ

案件の事実として言えるのは、結果的にPythonとPySideの専用デスクトップアプリにしたことです。なぜその選択になったかという当時の経緯は、ここでは語りません。代わりに、同じ分岐に立ったときの私の判断基準を書きます。

### Excelマクロを選ぶ場合

マクロは導入が軽く、現場にもなじみがあります。ただし一般に、次の点が弱くなりがちです。

- 処理履歴を残す仕組みを自前で作る必要がある
- 重複チェックや形式統一のロジックが、セル参照に埋もれて読みにくくなる
- テストを自動化しにくい

### 既存ツールを選ぶ場合

既存のRPAやBIツールは、業務の流れがツールの想定に合うなら有力です。一方、入力ファイルの形式が担当者ごとにばらつく場合は、取り込み前の整形に手間がかかります。

### 私なら専用アプリを選ぶ条件

次の三つが揃うなら、私は専用アプリを選びます。

- 入力の形式ゆれを吸収する処理が中心になる
- 重複チェックや履歴など、検証可能なロジックが必要になる
- 使う人が、ファイルを選んでボタンを押す以上の操作をしたくない

今回の構成はPython、Pandas、OpenPyXL、SQLiteです。この三条件に対して素直に組める選択でした。

## 実装の核：読み込みから履歴まで

実装した機能は、一括読み込み、形式統一、重複チェック、自動集計、Excel帳票出力、処理履歴です。以下は、同種の処理を組む場合の最小構成の例です。列名は「たとえば」の仮定です。

### 一括読み込みと形式統一

```python:loader.py
from pathlib import Path
import pandas as pd

# たとえば、ファイルごとに列名が違う場合の対応表
COLUMN_MAP = {
    "日付": "date",
    "店舗": "store",
    "店舗名": "store",
    "商品コード": "sku",
    "金額": "amount",
    "売上": "amount",
}
REQUIRED = ["date", "store", "sku", "amount"]


def load_files(paths):
    frames = []
    for p in paths:
        df = pd.read_excel(p, dtype=str)
        df = df.rename(columns=COLUMN_MAP)
        missing = [c for c in REQUIRED if c not in df.columns]
        if missing:
            raise ValueError(f"{Path(p).name}: 必要な列がありません {missing}")
        df = df[REQUIRED].copy()
        df["source_file"] = Path(p).name
        frames.append(df)
    return pd.concat(frames, ignore_index=True)


def normalize(df):
    df = df.copy()
    for col in ["store", "sku"]:
        df[col] = df[col].str.strip()
    df["date"] = pd.to_datetime(df["date"], errors="coerce")
    df["amount"] = pd.to_numeric(
        df["amount"].str.replace(",", "", regex=False), errors="coerce"
    )
    return df
```

ポイントは三つです。

- `dtype=str` で読み、型の判断を自分のコードに集約する。Excel側の自動型変換に任せると、先頭ゼロの欠落などが起きる。
- 必須列が足りないファイルは、集計前に止める。途中まで処理して壊れるより安全である。
- 日付や金額が変換できない行は `NaT` や `NaN` になる。次のステップで、捨てずに「要確認」として扱う。

### 重複チェックと自動集計

```python:process.py
KEY = ["date", "store", "sku"]


def split_invalid_and_duplicates(df):
    invalid = df[df[["date", "amount"]].isna().any(axis=1)]
    valid = df.drop(invalid.index)
    dup_mask = valid.duplicated(subset=KEY, keep="first")
    return valid[~dup_mask], valid[dup_mask], invalid


def aggregate(valid):
    return (
        valid.assign(month=valid["date"].dt.to_period("M").astype(str))
        .groupby(["month", "store"], as_index=False)["amount"]
        .sum()
    )
```

重複は黙って消しません。`duplicates` と `invalid` を別の表として返し、画面と帳票に出せるようにします。自動で消す処理は、あとで「なぜこの数字なのか」を説明できなくなるからです。

### 帳票出力と処理履歴

```python:output.py
import sqlite3
from datetime import datetime
import pandas as pd


def export_report(path, summary, duplicates, invalid):
    with pd.ExcelWriter(path, engine="openpyxl") as w:
        summary.to_excel(w, sheet_name="集計", index=False)
        duplicates.to_excel(w, sheet_name="重複", index=False)
        invalid.to_excel(w, sheet_name="要確認", index=False)


def init_db(db_path):
    con = sqlite3.connect(db_path)
    con.execute(
        """CREATE TABLE IF NOT EXISTS history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_at TEXT NOT NULL,
            files TEXT NOT NULL,
            valid_rows INTEGER NOT NULL,
            dup_rows INTEGER NOT NULL,
            invalid_rows INTEGER NOT NULL,
            report_path TEXT NOT NULL
        )"""
    )
    return con


def log_run(con, files, valid, dup, invalid, report_path):
    con.execute(
        "INSERT INTO history (run_at, files, valid_rows, dup_rows,"
        " invalid_rows, report_path) VALUES (?, ?, ?, ?, ?, ?)",
        (datetime.now().isoformat(timespec="seconds"), ",".join(files),
         len(valid), len(dup), len(invalid), report_path),
    )
    con.commit()
```

履歴には、いつ、どのファイルを、何行処理し、何行が重複や要確認だったかを残します。件数だけでも、数か月後に「この月は何が起きたか」を追えます。SQLの値は必ずプレースホルダで渡します。

## ITに詳しくない担当者向けに削ったもの

案件の事実は、ITに詳しくない担当者でも使える画面にしたことです。個々の画面の中身までは事実として書けません。そこで、私ならこう決めるという「やらないこと」を挙げます。

- 設定項目を増やさない。列の対応表や集計キーは、開発側が持つ。担当者に見せるのは、ファイル選択と実行だけである。
- 途中で判断を求めない。重複を消すか残すかの確認ダイアログは出さない。結果は帳票の別シートに分けて出す。
- エラー文を技術用語にしない。「必要な列がありません」のように、どのファイルのどこが問題かを日本語で示す。
- 手順を分岐させない。ボタンの順序を一本道にして、標準手順を画面そのものにする。
- 例外処理を画面から触らせない。要確認の行は、元のExcelを直して再実行する流れにする。

削る基準は一つです。担当者が判断を迷う箇所は、判断を減らすか、判断を後回しにできる形にします。標準化とは、迷いどころを減らすことだと私は考えています。

## 結果：定型のデータ処理作業時間を約75%削減

この案件の結果は次のとおりです。

- 定型のデータ処理作業時間を約75%削減した
- 手順を標準化した
- 入力ミスを防いだ

時間の削減だけでなく、手順の標準化とミスの防止も成果でした。月次作業は誰がやっても同じ手順と同じ結果になって初めて、引き継ぎもしやすくなります。

## 同じ課題に直面したら、まず着手したい3つのこと

以下は私の助言です。この案件で実際にこの順に進めたという意味ではありません。

### 1. 入力ファイルを全部集めて、ゆれを棚卸しする

列名、日付の書式、金額のカンマ、全角半角、空行の入り方を一覧にします。形式統一のコードは、この一覧からほぼ機械的に書けます。

### 2. 重複の定義を、業務担当者と言葉で決める

「同じ日付、店舗、商品なら重複」のようなキーを、コードより先に合意します。ここが曖昧だと、チェックが正しいかどうかを誰も判定できません。

### 3. 出力帳票と履歴の形を先に決める

担当者が最終的に見るのは帳票です。集計、重複、要確認の三枚に分けるなど、出力を先に固めると、内部処理の設計がぶれません。履歴の項目も、このときに決めます。

## 落とし穴

- 重複を自動で消すと、数字の根拠を説明できなくなる。
- `dtype=str` を使わないと、コードや日付が意図せず変換される。
- 列名の対応表をコードに埋め込むと、新形式のファイルが来るたびに修正が必要になる。設定ファイルへの切り出しは、運用が安定してから検討する。
- 画面に機能を足し続けると、ITに詳しくない担当者には使えなくなる。

## まとめ

複数Excelの転記は、一括読み込み、形式統一、重複チェック、自動集計、帳票出力、処理履歴の六つで置き換えられます。この案件では、定型のデータ処理作業時間を約75%削減できました。成果を支えたのは、担当者に判断を求める箇所を減らす設計だったと、私は考えています。

---

私は「Web・業務システム／アプリ開発」をお仕事としてお受けしています。Excelの手作業転記を、重複チェックや処理履歴を備えた業務アプリに置き換えたい場合に、この記事の考え方をそのまま使えます。
→ [Web・業務システム／アプリ開発について](https://shanaiai.com/services/system/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
