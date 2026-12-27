---
title: 工程ステータスの誤更新を防ぐ：遷移表・ロール・楽観ロックを少ない行数で実装
tags:
  - Python
  - SQLite
  - 設計
  - 権限管理
  - 業務システム
private: false
updated_at: '2026-12-23T09:00:15+09:00'
id: 377c074103e6ca2b24d7
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
生産管理や進捗管理の業務システムでは、「誰がどの状態へ変えてよいか」が曖昧だと、更新漏れや誤更新が起きます。この記事では、工程ステータスの更新を「遷移表」「ロール」「楽観ロック」「履歴」の4点で守る最小実装を、Pythonと標準のsqlite3で示します。

## 背景

私は過去に、中堅製造メーカー向けの生産管理・工程可視化システムで、工程別ステータスと担当者別の更新権限を実装しました。ただし、その案件の実装の細部をここで再現するわけではありません。以下は、同種の要件を今作るなら私ならこう書く、という例です。

扱う課題は次の2つです。

- 権限のない人が、工程を戻したり飛ばしたりできてしまう
- 二人が同時に画面を開いて更新すると、後勝ちで上書きされる

## 前提環境

- Python 3.10以上（標準ライブラリのみ）
- テストにpytestを使用
- DBはsqliteの例だが、考え方はMySQLやPostgreSQLでも同じ

## 設計方針

状態の変更を「現在の状態から次の状態へ、どのロールなら許すか」という表で持ちます。if文を画面ごとに書くと、判定がばらばらになるからです。

さらに、更新は次の順で一つのトランザクションにまとめます。

1. 現在の状態を読む
2. 遷移表でロールを検査する
3. versionを条件にUPDATEする
4. 履歴を1行追加する

## 実装

```python:progress.py
import sqlite3
from datetime import datetime, timezone

TRANSITIONS = {
    ("not_started", "in_progress"): {"worker", "leader"},
    ("in_progress", "done"): {"worker", "leader"},
    ("in_progress", "not_started"): {"leader"},
    ("done", "in_progress"): {"leader"},
}


class PermissionDenied(Exception):
    pass


class Conflict(Exception):
    pass


def init(db):
    db.executescript("""
    CREATE TABLE process (
      id INTEGER PRIMARY KEY, line TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'not_started',
      version INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE process_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT, process_id INTEGER NOT NULL,
      old_status TEXT NOT NULL, new_status TEXT NOT NULL,
      user_id TEXT NOT NULL, changed_at TEXT NOT NULL);
    """)


def change_status(db, process_id, new_status, user_id, role, expected_version):
    with db:
        row = db.execute(
            "SELECT status FROM process WHERE id=?", (process_id,)
        ).fetchone()
        if row is None:
            raise KeyError(process_id)
        old = row[0]
        if role not in TRANSITIONS.get((old, new_status), set()):
            raise PermissionDenied(f"{role}: {old} -> {new_status}")
        cur = db.execute(
            "UPDATE process SET status=?, version=version+1"
            " WHERE id=? AND version=?",
            (new_status, process_id, expected_version),
        )
        if cur.rowcount != 1:
            raise Conflict("他の人が先に更新しました")
        db.execute(
            "INSERT INTO process_history"
            "(process_id,old_status,new_status,user_id,changed_at)"
            " VALUES (?,?,?,?,?)",
            (process_id, old, new_status, user_id,
             datetime.now(timezone.utc).isoformat()),
        )
```

### 各部分の役割

- `TRANSITIONS`：許可する遷移とロールの一覧。表にない遷移は、誰でも拒否される。
- `with db:`：成功すればコミットし、例外が出ればロールバックする。履歴だけ残る、といった不整合を防げる。
- `WHERE id=? AND version=?`：読んだ時点から変わっていないときだけ更新する。これが楽観ロックである。
- `rowcount != 1`：他の人に先を越されたと判断し、`Conflict`を投げる。

## 動作確認

次のテストで、正常系、権限エラー、競合の3つを確認します。

```python:test_progress.py
import sqlite3
import pytest
from progress import init, change_status, PermissionDenied, Conflict


@pytest.fixture
def db():
    d = sqlite3.connect(":memory:")
    init(d)
    d.execute("INSERT INTO process(line) VALUES ('A')")
    d.commit()
    return d


def count_history(db):
    return db.execute("SELECT count(*) FROM process_history").fetchone()[0]


def test_ok(db):
    change_status(db, 1, "in_progress", "u1", "worker", 1)
    assert count_history(db) == 1


def test_denied(db):
    change_status(db, 1, "in_progress", "u1", "worker", 1)
    with pytest.raises(PermissionDenied):
        change_status(db, 1, "not_started", "u1", "worker", 2)
    assert count_history(db) == 1


def test_conflict(db):
    change_status(db, 1, "in_progress", "u1", "worker", 1)
    with pytest.raises(Conflict):
        change_status(db, 1, "done", "u2", "worker", 1)
```

`pytest -q`で3件とも通る想定です。拒否された操作では履歴が増えない点も、テストで押さえています。

## 落とし穴

- ロールはリクエストの値ではなく、認証済みのセッションやトークンから取る。画面から送られた値を信じると、表の意味がなくなる。
- 読み取りと更新の間に隙間があるため、権限検査と更新を別トランザクションにしない。
- 本番のMySQLやPostgreSQLでは、読み取りの分離レベルによって挙動が変わる場合がある。version条件付きUPDATEなら、分離レベルに強く依存せずに済む。
- `Conflict`は画面で「最新を読み込み直してください」と伝える前提で使う。黙って再試行すると、他人の更新を意図せず上書きしかねない。
- 履歴は更新・削除させない運用にする。誰がいつ戻したかを後で追えることが価値である。

## 本番で私ならどうするか

まず遷移表はコードに直書きし、変更をレビューの対象にします。管理画面で自由に編集できるようにすると、権限の変更が追跡しにくくなるためです。運用で本当に変更が頻繁になってから、テーブル化を検討します。

また、ダッシュボードの進捗集計は履歴ではなく`process`テーブルの現在値から出し、履歴は監査と原因調査に使い分けます。

## まとめ

工程ステータスの更新は、遷移表、ロール検査、versionつきUPDATE、履歴追加を一つのトランザクションにまとめると、誤更新と上書きを小さなコードで防げます。判定を一か所に集めると、テストも書きやすくなります。
