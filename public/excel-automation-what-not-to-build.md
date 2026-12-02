---
title: PySideでExcel一括読み込み中に画面が固まる問題をQThreadワーカーで解消する
tags:
  - Python
  - PySide6
  - Qt
  - pandas
  - Excel
private: false
updated_at: '2026-12-02T09:00:18+09:00'
id: f917fe1b9f32f5558082
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
複数のExcelを読み込むデスクトップアプリで、処理中にウィンドウが固まり、利用者が「壊れた」と感じてしまうことがあります。この記事では、PySide6でワーカーを別スレッドに移し、進捗表示と中止ボタンを付ける最小構成を示します。

## 背景と前提

私は過去に、PythonとPySideで複数Excelの集計を自動化するデスクトップアプリを一人で開発したことがあります。その経験から言うと、ITに詳しくない人が使うツールほど「反応がない状態」を嫌います。以下のコードは説明用の例で、実案件のコードではありません。

- Python 3.10以上
- PySide6
- pandasとopenpyxl

`pip install PySide6 pandas openpyxl` で揃います。

## 何が起きるのか

Qtのボタンのスロットで `pd.read_excel` を直接呼ぶと、その間はGUIのイベントループが止まります。再描画も操作も効かなくなります。

対策は、重い処理を別スレッドで動かすことです。[Qt for Python公式のQThreadの説明](https://doc.qt.io/qtforpython-6/PySide6/QtCore/QThread.html)では、ワーカーオブジェクトを `moveToThread()` でスレッドに移す方法が紹介されています。この記事もその形に沿います。

## 実装

### ワーカー

```python:worker.py
from pathlib import Path

import pandas as pd
from PySide6.QtCore import QObject, Signal, Slot


class ImportWorker(QObject):
    progress = Signal(int, int, str)  # 完了数, 全体数, ファイル名
    finished = Signal(object)         # 結合したDataFrame
    failed = Signal(str)              # 利用者向けメッセージ

    def __init__(self, paths):
        super().__init__()
        self._paths = [Path(p) for p in paths]
        self._cancel = False

    def cancel(self):
        # 単純な真偽値の代入なので、GUI側から呼んでよい
        self._cancel = True

    @Slot()
    def run(self):
        current = ""
        frames = []
        total = len(self._paths)
        try:
            for i, path in enumerate(self._paths):
                if self._cancel:
                    self.failed.emit("取り込みを中止しました")
                    return
                current = path.name
                self.progress.emit(i, total, current)
                frames.append(pd.read_excel(path, dtype=str))
            self.progress.emit(total, total, "")
            self.finished.emit(pd.concat(frames, ignore_index=True))
        except Exception as e:
            self.failed.emit(f"{current} を読み込めません: {e}")
```

ポイントは次の三つです。

- ワーカーはGUI部品に触れない。結果はシグナルだけで返す。
- 例外は必ず `failed` に変換する。スレッド内で例外が漏れると、利用者には何も見えない。
- 中止はファイル単位で確認する。1ファイルの読み込み中は止められない。

### ウィンドウ

```python:main.py
import sys

from PySide6.QtCore import QThread
from PySide6.QtWidgets import (
    QApplication, QFileDialog, QLabel, QProgressBar,
    QPushButton, QVBoxLayout, QWidget,
)

from worker import ImportWorker


class MainWindow(QWidget):
    def __init__(self):
        super().__init__()
        self.setWindowTitle("Excel取り込み")
        self.start_btn = QPushButton("ファイルを選んで開始")
        self.cancel_btn = QPushButton("中止")
        self.cancel_btn.setEnabled(False)
        self.bar = QProgressBar()
        self.label = QLabel("待機中")
        layout = QVBoxLayout(self)
        for w in (self.start_btn, self.cancel_btn, self.bar, self.label):
            layout.addWidget(w)
        self.start_btn.clicked.connect(self.choose_and_start)
        self.cancel_btn.clicked.connect(self.cancel)
        self._thread = None
        self._worker = None

    def choose_and_start(self):
        paths, _ = QFileDialog.getOpenFileNames(
            self, "Excelを選択", "", "Excel (*.xlsx)"
        )
        if not paths:
            return
        self.start_btn.setEnabled(False)
        self.cancel_btn.setEnabled(True)
        self.bar.setRange(0, len(paths))
        self.bar.setValue(0)

        self._thread = QThread(self)
        self._worker = ImportWorker(paths)
        self._worker.moveToThread(self._thread)
        self._thread.started.connect(self._worker.run)
        self._worker.progress.connect(self.on_progress)
        self._worker.finished.connect(self.on_done)
        self._worker.failed.connect(self.on_failed)
        self._worker.finished.connect(self._thread.quit)
        self._worker.failed.connect(self._thread.quit)
        self._thread.finished.connect(self._worker.deleteLater)
        self._thread.finished.connect(self._thread.deleteLater)
        self._thread.start()

    def cancel(self):
        if self._worker:
            self._worker.cancel()

    def on_progress(self, done, total, name):
        self.bar.setValue(done)
        self.label.setText(f"{done}/{total} {name}")

    def on_done(self, df):
        self.label.setText(f"完了: {len(df)}行")
        self._reset()

    def on_failed(self, message):
        self.label.setText(message)
        self._reset()

    def _reset(self):
        self.start_btn.setEnabled(True)
        self.cancel_btn.setEnabled(False)


if __name__ == "__main__":
    app = QApplication(sys.argv)
    win = MainWindow()
    win.show()
    sys.exit(app.exec())
```

- シグナルの受け側はメインスレッドにあるQObjectである。そのため、スロットはメインスレッドで実行される。
- `finished` と `failed` の両方を `thread.quit` につなぐ。片方を忘れると、スレッドが残る。
- 開始ボタンは処理中に無効化する。二重実行を防ぐ最も簡単な方法である。

## 動作確認

- 数十MBのExcelを複数選び、処理中にウィンドウを動かす。動けば成功である。
- 途中で中止を押し、「取り込みを中止しました」と表示されることを確認する。
- このコードでは中止も `failed` で通知するため、エラーと区別したい場合は中止専用のシグナルを分けるとよい。
- 壊れたファイルを混ぜ、ファイル名つきのエラーが出ることを確認する。

## 落とし穴

- ワーカー内でラベルやプログレスバーを直接更新してはならない。クラッシュや不安定な描画の原因になる。
- `self._thread` と `self._worker` への参照を保持しないと、ガベージコレクションで処理が途中で消えることがある。
- ウィンドウを閉じるときに実行中なら、`quit()` と `wait()` を呼ぶのが安全である。
- pandasの読み込みはCPU処理が重いため、スレッドでもPythonのGILの影響を受ける。画面は動くが、速くはならない。速度が必要なら、プロセス分割を検討する。

## 本番で私ならこうします

- 進捗は「ファイル数」で出す。行数ベースの進捗は、読み込み前に総数を知る手間がかかる。
- エラー文は、ファイル名と原因を日本語で出す。利用者が自分で直して再実行できるようにするためである。
- 中止はファイル単位で十分と割り切る。中途半端な状態を残さないほうが重要である。

## まとめ

重い処理をワーカーに分け、結果をシグナルで返す構成にすると、固まらないGUIが少ないコードで作れます。ポイントは、GUI部品に触れない、例外を必ずシグナルにする、スレッドを確実に終了させる、の三つです。
