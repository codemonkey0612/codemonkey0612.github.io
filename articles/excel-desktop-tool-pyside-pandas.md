---
title: 複数Excelの手作業を約75%減らした案件から考える、非エンジニアが使い続けられる業務ツールの作り方
emoji: 🧮
type: tech
topics:
  - python
  - pandas
  - pyside
  - excel
  - sqlite
published: true
published_at: 2026-12-14 09:00
---

## 先に結論

複数Excelの転記・集計を自動化した単独開発案件では、定型のデータ処理作業時間を約75%削減できました。手順は標準化され、入力ミスも防げています。使ったのはWebアプリではなく、PySide＋pandasのデスクトップアプリです。

この記事は、非エンジニアが毎日使う社内ツールを作る方に向けて書いています。案件の事実と、そこから私が考える設計の勘所を分けて整理します。コードは同種の処理を再現した例で、案件のコードそのものではありません。

## 最初の状況：転記・集計と入力ミス、重複処理

案件は小売・サービス企業向けの業務自動化です。期間は2021年5月から2022年2月で、チームは3名でした。内訳はエンジニア1名と業務担当2名です。

私は単独の開発担当として、業務分析、要件定義、UI設計、データ処理、テスト、導入支援までを担当しました。

課題は、複数のExcelから手作業で転記・集計していたことです。時間がかかるうえに、入力ミスや重複処理が起きていました。

このタイプの業務は、どの会社にもあります。手作業の転記には、次の三つの弱点が一般にあります。

- 作業量がファイル数に比例して増える
- 転記ミスがあっても後から気づきにくい
- 同じデータを二度処理しても止める仕組みがない

## 検討したこと：誰が毎日使うかから逆算する

技術選定は、毎日使う人から逆算して考えるのが基本です。この案件では、デスクトップアプリ（Python、PySide、pandas）で実装しました。

ここからは、同じ状況で私ならどう考えるかを書きます。

### デスクトップアプリを選ぶ判断軸

Webアプリにするかデスクトップアプリにするかは、次の観点で比べます。

- データの置き場所：Excelが担当者のPCやファイルサーバーにあるなら、ローカルで直接読めるほうが手間が少ない
- 運用の負担：Webアプリはサーバーの用意、認証、保守が必要になる。利用者が少数なら過剰になりやすい
- 配布：デスクトップアプリは実行ファイルの配布が課題になる。ただし利用者が限られていれば管理しやすい
- 画面の複雑さ：ファイルを選んで実行し、結果を確認する程度なら、デスクトップのUIで十分に足りる

逆に、利用者が多く拠点が分散している場合や、常に最新版を強制したい場合は、Webが向きます。Excelの業務をなくす目的ではなく、既存の手順を短くする目的なら、担当者のPCで完結する形が馴染みやすいと私は考えます。

## 実装した構成

実装した機能は次の六つです。

- 複数ファイルの一括読み込み
- 形式の統一
- 重複チェック
- 自動集計
- Excel帳票出力
- 処理履歴

スタックはPython、PySide、SQLite、Pandas、OpenPyXLで、REST APIも使っています。以下は、この六つの機能をPySide6で再現した最小の例です。列名や項目は仮のものです。

### 読み込みと形式の統一

```python:core.py
from pathlib import Path
import pandas as pd

# ファイルごとに違う列名を、内部の共通名へそろえる対応表
COLUMN_MAP = {
    "日付": "date", "取引日": "date",
    "店舗": "store", "店舗名": "store",
    "金額": "amount", "売上": "amount",
}
KEY = ["date", "store", "amount"]


def load_files(paths):
    """複数のExcelを読み、共通の列だけを縦に結合する。"""
    frames = []
    for p in paths:
        df = pd.read_excel(p, dtype=str)  # まず文字列で読み、型変換は後でまとめて行う
        df = df.rename(columns=COLUMN_MAP)
        missing = set(KEY) - set(df.columns)
        if missing:
            raise ValueError(f"{Path(p).name}: 必要な列がありません {sorted(missing)}")
        df = df[KEY].copy()
        df["source"] = Path(p).name  # どのファイル由来か追えるようにする
        frames.append(df)
    return pd.concat(frames, ignore_index=True)


def normalize(df):
    """型を統一し、変換できない行は別に返す。"""
    df = df.copy()
    df["date"] = pd.to_datetime(df["date"], errors="coerce")
    df["amount"] = pd.to_numeric(
        df["amount"].str.replace(",", "", regex=False), errors="coerce"
    )
    df["store"] = df["store"].str.strip()
    bad_mask = df[["date", "amount"]].isna().any(axis=1)
    return df[~bad_mask].copy(), df[bad_mask].copy()
```

ポイントは、最初にすべて文字列で読むことです。pandasの自動型推定に任せると、列の中身によって型が変わります。その結果、ファイルごとに挙動が揺れます。

変換できなかった行は捨てずに `bad` として返します。画面に「この行が読めませんでした」と出すためです。

### 重複チェックと集計

```python:core.py（続き）
def split_duplicates(df):
    """キー列が同じ行は先頭だけ残し、残りを重複として返す。"""
    dup_mask = df.duplicated(subset=KEY, keep="first")
    return df[~dup_mask].copy(), df[dup_mask].copy()


def summarize(df):
    """店舗×月で金額を合計する。"""
    out = df.assign(month=df["date"].dt.strftime("%Y-%m"))
    return (
        out.groupby(["store", "month"], as_index=False)["amount"]
        .sum()
        .sort_values(["store", "month"])
    )
```

重複は削除せず、別のDataFrameとして取り出します。担当者が確認できる形で残すためです。自動で消すだけだと、判断の根拠が見えなくなります。

### Excel帳票出力と処理履歴

```python:report.py
import sqlite3
from datetime import datetime
import pandas as pd


def export_report(summary, dups, path):
    """集計と重複一覧を、1つのExcelに別シートで出力する。"""
    with pd.ExcelWriter(path, engine="openpyxl") as writer:
        summary.to_excel(writer, sheet_name="集計", index=False)
        dups.to_excel(writer, sheet_name="重複", index=False)
        ws = writer.sheets["集計"]
        ws.column_dimensions["A"].width = 24  # openpyxlのシート操作で体裁を整える
        ws.freeze_panes = "A2"


def log_history(db_path, files, rows, dup_rows, output):
    """処理の記録をSQLiteに追記する。"""
    with sqlite3.connect(db_path) as con:
        con.execute(
            "CREATE TABLE IF NOT EXISTS history ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, ran_at TEXT, "
            "files TEXT, rows INTEGER, dup_rows INTEGER, output TEXT)"
        )
        con.execute(
            "INSERT INTO history (ran_at, files, rows, dup_rows, output) "
            "VALUES (?, ?, ?, ?, ?)",
            (datetime.now().isoformat(timespec="seconds"),
             "\n".join(files), rows, dup_rows, output),
        )
```

処理履歴は、後で「いつ、どのファイルを処理したか」を確認するための記録です。SQLiteは単一ファイルで済みます。別途サーバーを立てる必要がないのも、デスクトップアプリと相性がよい点です。

### 画面

```python:main.py
import sys
from PySide6.QtWidgets import (
    QApplication, QFileDialog, QListWidget, QMessageBox,
    QPushButton, QTextEdit, QVBoxLayout, QWidget,
)
from core import load_files, normalize, split_duplicates, summarize
from report import export_report, log_history


class Window(QWidget):
    def __init__(self):
        super().__init__()
        self.setWindowTitle("Excel集計ツール")
        self.files = []
        self.list = QListWidget()
        self.log = QTextEdit(readOnly=True)
        pick = QPushButton("1. Excelファイルを選ぶ")
        run = QPushButton("2. 集計して保存する")
        pick.clicked.connect(self.pick_files)
        run.clicked.connect(self.run)
        layout = QVBoxLayout(self)
        for w in (pick, self.list, run, self.log):
            layout.addWidget(w)

    def pick_files(self):
        paths, _ = QFileDialog.getOpenFileNames(
            self, "ファイルを選択", "", "Excel (*.xlsx)")
        if paths:
            self.files = paths
            self.list.clear()
            self.list.addItems(paths)

    def run(self):
        if not self.files:
            QMessageBox.information(self, "確認", "先にファイルを選んでください。")
            return
        out, _ = QFileDialog.getSaveFileName(
            self, "保存先", "report.xlsx", "Excel (*.xlsx)")
        if not out:
            return
        try:
            df, bad = normalize(load_files(self.files))
            clean, dups = split_duplicates(df)
            export_report(summarize(clean), dups, out)
            log_history("history.db", self.files, len(clean), len(dups), out)
        except Exception as e:
            QMessageBox.warning(self, "処理できませんでした", str(e))
            return
        self.log.append(
            f"完了：{len(clean)}件を集計、重複{len(dups)}件、読めない行{len(bad)}件")


if __name__ == "__main__":
    app = QApplication(sys.argv)
    w = Window()
    w.resize(560, 480)
    w.show()
    sys.exit(app.exec())
```

ファイルが大きい場合は、処理を `QThread` などに逃がさないと画面が固まります。この例は短さを優先して、メインスレッドで実行しています。

## ITに詳しくない担当者が使える画面にするために

この案件では、ITに詳しくない担当者でも使える画面にしました。以下は、私ならそのために決める設計方針です。上のコードにも反映しています。

- 手順を番号で見せる：ボタンに「1.」「2.」と付け、迷う余地をなくす
- ボタンは最小限にする：設定項目を画面に並べず、必要な選択はファイルと保存先だけにする
- エラーは原因と対処を日本語で書く：例外の生の文面ではなく、「どのファイルのどの列か」を示す
- 結果は件数で返す：集計件数、重複件数、読めない行の件数を、完了時に必ず表示する
- 自動で消さず、見える形で残す：重複はシートに出し、人が確認できるようにする
- 出力は使い慣れた形にする：結果は、担当者が普段扱うExcel帳票で受け取れるようにする

要するに、ツールの使い方を覚えさせるのではなく、迷わず押せる順序を画面で示すことが大切です。

## 結果

定型のデータ処理作業時間は約75%削減できました。手順は標準化され、入力ミスも防げています。

手順が標準化されると、特定の人しかできない作業が減ります。履歴が残れば、後から確認もできます。時間の削減だけでなく、品質の安定にもつながったと考えています。

## 同じ課題に直面したら最初にやる3つのこと

私なら、次の三つから始めます。

1. 実際のExcelを数ファイル見せてもらう：列名の揺れ、結合セル、空行など、現場特有の癖を先に把握する
2. 「重複」と「ミス」の定義を担当者と決める：どの列が同じなら重複か、どの値なら異常かを言葉にする（上のコードの `KEY` に当たる部分）
3. 一番簡単な一連の流れを先に動かす：読み込み、集計、出力までを最小構成で通し、担当者に触ってもらってから機能を足す

## 落とし穴

- 型推定に任せる：ファイルごとに型が揺れ、集計が静かにずれる。まず文字列で読み、明示的に変換する
- 重複を黙って消す：後から「なぜ件数が合わないのか」が説明できなくなる
- 配布を後回しにする：実行環境の用意と更新の方法を、導入前に決めておく必要がある
- 例外をそのまま見せる：担当者が次に何をすればよいか分からなくなる

## まとめ

複数Excelの転記・集計は、読み込み、形式統一、重複チェック、集計、帳票出力、履歴という流れに分けると整理できます。この案件ではその流れをPySide＋pandasのデスクトップアプリにして、定型作業時間を約75%削減しました。

ツールが使い続けられるかどうかは、機能の多さではなく、毎日使う人が迷わないかで決まります。技術選定も画面設計も、そこから逆算するのが私のやり方です。

---

私は「Web・業務システム／アプリ開発」をお仕事としてお受けしています。Excel作業の自動化や、非エンジニア向けの業務ツールの設計・開発も、この領域でご相談いただけます。
→ [Web・業務システム／アプリ開発について](https://shanaiai.com/services/system/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
