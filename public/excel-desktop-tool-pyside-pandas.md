---
title: PySide6とpandasでExcel処理中の画面フリーズを防ぐ：QThreadで進捗表示と中止を実装
tags:
  - Python
  - PySide6
  - pandas
  - Qt
  - Excel
private: false
updated_at: '2026-12-14T09:00:17+09:00'
id: 453c8197e22c2d01dfd6
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
## 問題と得られるもの

PySide6のボタン処理の中でpandasがExcelを読み込むと、その間は画面が固まります。OSに「応答なし」と表示されることもあります。この記事では処理をワーカースレッドへ移します。進捗表示と、ファイル単位でのキャンセルも付けます。

## 前提

- Python 3系、PySide6、pandas、openpyxl
- 複数のExcelを読み込んで集計するデスクトップアプリ

私は以前、複数Excelの転記・集計を自動化するデスクトップアプリを、PySide＋pandasで単独開発しました。以下は同種の処理を再現した例で、その案件のコードではありません。

## 固まる理由

Qtの画面更新はメインスレッドのイベントループが行います。ボタンのスロットで重い処理をすると、ループが止まります。その間は再描画もクリックも処理されません。

対策は、重い処理を別スレッドで動かすことです。結果と進捗はシグナルでメインスレッドへ返します。

## 実装

### ワーカー

```python:worker.py
from pathlib import Path

import pandas as pd
from PySide6.QtCore import QObject, Signal, Slot


class Worker(QObject):
    progress = Signal(int, int, str)  # 完了数, 全体数, ファイル名
    finished = Signal(object)         # 結合したDataFrame
    failed = Signal(str)
    cancelled = Signal()

    def __init__(self, paths):
        super().__init__()
        self._paths = list(paths)
        self._cancel = False

    def cancel(self):
        # GUIスレッドから呼ぶ。フラグを立てるだけにする
        self._cancel = True

    @Slot()
    def run(self):
        try:
            frames = []
            total = len(self._paths)
            for i, p in enumerate(self._paths):
                if self._cancel:
                    self.cancelled.emit()
                    return
                self.progress.emit(i, total, Path(p).name)
                df = pd.read_excel(p, dtype=str)
                df["source"] = Path(p).name
                frames.append(df)
            self.progress.emit(total, total, "")
            self.finished.emit(pd.concat(frames, ignore_index=True))
        except Exception as e:
            self.failed.emit(f"{type(e).__name__}: {e}")
```

ポイントは三つです。

- `QObject` を継承し、`run` をスロットにする。スレッドを継承する書き方より、後始末が単純
- ワーカーの中ではウィジェットに一切触れない。通知はシグナルだけで行う
- キャンセルは、ファイルの切れ目でフラグを見て止める

### 画面側

```python:main.py
import sys

from PySide6.QtCore import QThread
from PySide6.QtWidgets import (
    QApplication, QFileDialog, QMessageBox,
    QProgressBar, QPushButton, QVBoxLayout, QWidget,
)

from worker import Worker


class Window(QWidget):
    def __init__(self):
        super().__init__()
        self.setWindowTitle("Excel読み込み")
        self.thread_ = None
        self.worker = None
        self.pick = QPushButton("ファイルを選んで開始")
        self.stop = QPushButton("中止")
        self.stop.setEnabled(False)
        self.bar = QProgressBar()
        layout = QVBoxLayout(self)
        for w in (self.pick, self.stop, self.bar):
            layout.addWidget(w)
        self.pick.clicked.connect(self.start)
        self.stop.clicked.connect(self.cancel)

    def start(self):
        paths, _ = QFileDialog.getOpenFileNames(
            self, "選択", "", "Excel (*.xlsx)")
        if not paths:
            return
        self.pick.setEnabled(False)
        self.stop.setEnabled(True)
        self.bar.setRange(0, len(paths))
        self.bar.setValue(0)

        self.thread_ = QThread(self)
        self.worker = Worker(paths)
        self.worker.moveToThread(self.thread_)
        self.thread_.started.connect(self.worker.run)
        self.worker.progress.connect(self.on_progress)
        self.worker.finished.connect(self.on_done)
        self.worker.failed.connect(self.on_failed)
        self.worker.cancelled.connect(self.on_cancelled)
        for sig in (self.worker.finished, self.worker.failed,
                    self.worker.cancelled):
            sig.connect(self.thread_.quit)
        self.thread_.finished.connect(self.cleanup)
        self.thread_.start()

    def cancel(self):
        if self.worker:
            self.worker.cancel()
            self.stop.setEnabled(False)

    def on_progress(self, done, total, name):
        self.bar.setValue(done)
        self.bar.setFormat(f"{done}/{total} {name}")

    def on_done(self, df):
        QMessageBox.information(self, "完了", f"{len(df)}行を読み込みました。")

    def on_failed(self, msg):
        QMessageBox.warning(self, "処理できませんでした", msg)

    def on_cancelled(self):
        QMessageBox.information(self, "中止", "処理を中止しました。")

    def cleanup(self):
        self.worker.deleteLater()
        self.thread_.deleteLater()
        self.worker = None
        self.thread_ = None
        self.pick.setEnabled(True)
        self.stop.setEnabled(False)


if __name__ == "__main__":
    app = QApplication(sys.argv)
    w = Window()
    w.show()
    sys.exit(app.exec())
```

押さえる点は次のとおりです。

- `moveToThread` の後、`started` に `run` をつなぐ
- 終了系のシグナルを `thread_.quit` につなぐ。スレッドのイベントループを止めるため
- スレッドが完全に止まってから `finished` で後始末をする。ここでボタンの状態も戻す
- 処理中は開始ボタンを無効にする。二重起動を防ぐため

## 動作確認

- `run` のループに一時的に `time.sleep(1)` を入れる。ウィンドウを動かしても進捗バーが更新されるか確認する
- 処理中に中止を押す。現在のファイルが終わった時点で止まるはず
- 壊れたファイルを混ぜる。`failed` のダイアログが出て、ボタンが元に戻るか確認する

## 落とし穴

- **ワーカーからウィジェットを触る**：動作が不安定になる。必ずシグナルで返す
- **ウィンドウを閉じるタイミング**：処理中に閉じると、スレッドが残って警告が出る。私なら `closeEvent` で `cancel` を呼び、`thread_.wait()` で待つ
- **途中で止められない**：`read_excel` は1ファイルの途中では止められない。巨大な1ファイルには、このキャンセルは効かない
- **GILの影響**：Pythonで重い計算をすると、スレッドでも画面が少し重くなることがある。その場合は、別プロセスに分けることを検討する
- **例外の文面をそのまま出す**：この例は短さ優先。実運用では、どのファイルのどの列かを日本語で示すように変える

## まとめ

重い処理をワーカーに移し、シグナルで進捗と結果を返すだけで、デスクトップツールの体感は大きく変わります。非エンジニアの担当者にとって、固まる画面は「壊れた」という不安に直結します。

私なら最初から、進捗表示と中止ボタンをセットで入れます。後から足すより、最初から組み込むほうが手戻りが少ないからです。
