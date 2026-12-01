---
title: pgvectorのRAG検索でテナント漏えいを防ぐ：RLSとpytestで強制する
tags:
  - PostgreSQL
  - pgvector
  - rag
  - Python
  - pytest
private: false
updated_at: '2026-12-01T09:00:18+09:00'
id: 3aa9601025432a18d02c
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
## 問題と得られるもの

マルチテナントの RAG では、ベクトル検索の WHERE に `tenant_id` を書き忘れると他社の文書が回答に混ざります。この記事では PostgreSQL の行レベルセキュリティ（RLS）で検索側を強制し、pytest で「他テナントが絶対に返らない」ことを確認する方法を示します。

アプリ側のフィルタだけに頼らず、DB 側でも止める二重化が狙いです。

## 前提環境

- PostgreSQL と pgvector 拡張が入っていること
- Python 3 と psycopg 3、pytest
- 検証用に 3 次元のベクトルを使う。本番では埋め込みモデルの次元に合わせること

## ステップ1：テーブルと RLS ポリシー

```sql:schema.sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE chunks (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  doc_id text NOT NULL,
  body text NOT NULL,
  embedding vector(3) NOT NULL
);

ALTER TABLE chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE chunks FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON chunks
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE ROLE app_user LOGIN PASSWORD 'change-me' NOSUPERUSER NOBYPASSRLS;
GRANT SELECT, INSERT ON chunks TO app_user;
GRANT USAGE ON SEQUENCE chunks_id_seq TO app_user;
```

ポイントは次の 3 つです。

- `FORCE ROW LEVEL SECURITY` により、テーブル所有者にもポリシーが適用される
- `current_setting` の第 2 引数 `true` により、未設定でもエラーにならず NULL が返る。`nullif` で空文字も NULL になる
- テナントが未設定なら条件が真にならず、0 件が返る。「忘れたら全件」ではなく「忘れたら 0 件」に倒れる

アプリ用ロールは、スーパーユーザーや BYPASSRLS を持たないものにします。これらの権限があると RLS は効きません。

## ステップ2：テナントをトランザクション単位で設定する

```python:db.py
from contextlib import contextmanager
import psycopg


@contextmanager
def tenant_tx(conn: psycopg.Connection, tenant_id: str):
    with conn.transaction():
        conn.execute(
            "SELECT set_config('app.tenant_id', %s, true)", (tenant_id,)
        )
        yield conn


def search(conn, tenant_id: str, query_vec: list[float], k: int = 5):
    vec = "[" + ",".join(str(x) for x in query_vec) + "]"
    with tenant_tx(conn, tenant_id) as c:
        return c.execute(
            "SELECT doc_id, body FROM chunks "
            "ORDER BY embedding <=> %s::vector LIMIT %s",
            (vec, k),
        ).fetchall()
```

`set_config` の第 3 引数 `true` は、設定をトランザクション内に限定する指定です。コネクションプールを使う場合、セッション単位で設定すると前のリクエストのテナントが残る事故につながります。この形なら、トランザクションが終わった時点で設定は消えます。

検索クエリには `tenant_id` を書いていません。あえて書かず、DB に任せています。

## ステップ3：漏えいを検出するテスト

他テナントのチャンクに、検索クエリと完全に同じベクトルを持たせます。フィルタがなければ必ず 1 位に来るので、漏れがあれば確実に失敗します。

```python:test_isolation.py
import os
import uuid
import psycopg
import pytest
from db import search, tenant_tx

DSN = os.environ["APP_DSN"]  # app_user で接続する DSN
A, B = str(uuid.uuid4()), str(uuid.uuid4())
VEC = "[1,0,0]"


@pytest.fixture
def conn():
    with psycopg.connect(DSN) as c:
        yield c


def insert(conn, tenant, doc, vec):
    with tenant_tx(conn, tenant):
        conn.execute(
            "INSERT INTO chunks (tenant_id, doc_id, body, embedding) "
            "VALUES (%s, %s, %s, %s::vector)",
            (tenant, doc, "text", vec),
        )


@pytest.fixture(autouse=True)
def seed(conn):
    insert(conn, B, "b_secret", VEC)
    insert(conn, A, "a_doc", "[0.9,0.1,0]")


def test_only_own_tenant_returned(conn):
    rows = search(conn, A, [1, 0, 0], k=10)
    assert rows
    assert {r[0] for r in rows} == {"a_doc"}


def test_no_tenant_returns_nothing(conn):
    rows = conn.execute("SELECT * FROM chunks").fetchall()
    assert rows == []


def test_cannot_insert_for_other_tenant(conn):
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        with tenant_tx(conn, A):
            conn.execute(
                "INSERT INTO chunks (tenant_id, doc_id, body, embedding) "
                "VALUES (%s, 'x', 'x', '[1,0,0]')",
                (B,),
            )
```

テストを繰り返し流す場合は、テスト用 DB を毎回作り直すか、終了時に削除してください。

## 動作確認

1. `APP_DSN` に `app_user` の接続情報を設定する
2. `pytest test_isolation.py` を実行する
3. `ALTER TABLE chunks NO FORCE ROW LEVEL SECURITY;` と、所有者での接続に変えて、失敗に転じることも確認する。テストが本当に漏れを検出できる証拠になる

## 落とし穴

- テストを管理者ロールで流すと、RLS が効かず他テナントの行が返ってテストが常に失敗する。原因の切り分けが難しくなるので、接続ロールは必ず本番と同じ非特権ロールにする
- 一般に、近似検索のインデックスと行フィルタを併用すると、フィルタ後の件数が k 件に満たないことがある。テナントごとのデータ量が偏る場合は、k 件返るかも別途テストする
- 管理用バッチや移行処理が別ロールで動くなら、そのロールの権限も棚卸しする
- RLS は検索だけの対策である。キャッシュやログ、回答の参照元表示にも他テナントの内容が混ざらないか、別に確認する

## 本番での考え方

私なら、アプリ側の `WHERE tenant_id = ...` と RLS の両方を入れ、この漏えいテストを CI に常設します。新しいテーブルを足したときに、同じテストの雛形をコピーする運用がおすすめです。権限の抜けは、実装時より後の変更で起きやすいからです。

## まとめ

- テナント分離は、アプリのフィルタだけでなく DB の RLS でも強制する
- テナント設定はトランザクション単位にして、プールでの持ち越しを防ぐ
- 同一ベクトルを他テナントに置くテストで、漏れを確実に検出する
- テストは本番と同じ非特権ロールで実行する
