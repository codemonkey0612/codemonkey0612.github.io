---
title: pgvectorのRAG検索で他テナント混入を防ぐ：RLSとテナント固定の実装
tags:
  - PostgreSQL
  - pgvector
  - rag
  - FastAPI
  - Python
private: false
updated_at: '2026-12-07T09:00:18+09:00'
id: 2d6c5484c384b1e756b9
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
マルチテナントのRAGで、権限フィルタをアプリ側の WHERE 句に頼ると、書き忘れた1箇所が漏えいになります。この記事では、PostgreSQL の行レベルセキュリティ（RLS）でテナント分離をDB側に寄せる実装を示します。ベクトル検索のクエリを書く人が、フィルタを意識しなくても安全になる形を目指します。

## 前提

- PostgreSQL と pgvector 拡張が使えること
- Python と psycopg（v3）を使うこと
- 以下のコードは構成を示す最小例で、バージョン固有の機能には依存しない

私は AIエージェント・マルチテナントSaaS の開発（2024-04〜2026-07）で、企業単位のデータ分離とロール別権限、RAG構築を担当しました。ただし以下の実装手順は、その案件で行ったことの再現ではありません。「私ならこう組む」という一般的な設計です。

## 考え方：フィルタを書く人に任せない

アプリ側で `WHERE tenant_id = ...` を付ける方式は、クエリが増えるほど漏れる余地が増えます。RLS を使うと、ポリシーに合わない行は、SQLにフィルタがなくても見えません。

私なら次の3点を守ります。

- テナントIDはリクエストごとにセッション変数へ入れる
- アプリ用DBロールはテーブル所有者にしない
- ポリシーを書かないテーブルは、RLS有効化だけで全拒否にする

## 手順1：テーブルとポリシー

```sql:schema.sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE chunks (
  id        bigserial PRIMARY KEY,
  tenant_id text NOT NULL,
  min_role  int  NOT NULL DEFAULT 1,
  doc_id    text NOT NULL,
  body      text NOT NULL,
  embedding vector(3) NOT NULL
);

ALTER TABLE chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE chunks FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON chunks
  USING (
    tenant_id = current_setting('app.tenant_id', true)
    AND min_role <= COALESCE(NULLIF(current_setting('app.role_rank', true), '')::int, 0)
  );

CREATE ROLE app_user LOGIN PASSWORD 'change-me';
GRANT SELECT, INSERT ON chunks TO app_user;
GRANT USAGE ON SEQUENCE chunks_id_seq TO app_user;
```

- `vector(3)` は説明用の次元数である。実際は埋め込みモデルに合わせる
- `current_setting` の第2引数 `true` により、未設定時に例外でなく NULL を返す。NULL 比較は偽になり、全件非表示になる
- `FORCE` は所有者にもポリシーを適用する
- スーパーユーザーとBYPASSRLS属性のロールはRLSを無視する。アプリ接続には使えない

## 手順2：リクエストごとにテナントを固定する

```python:db.py
from contextlib import contextmanager
import psycopg

ROLE_RANK = {"viewer": 1, "member": 2, "admin": 3}


@contextmanager
def tenant_conn(dsn: str, tenant_id: str, role: str):
    with psycopg.connect(dsn) as conn:
        with conn.transaction():
            conn.execute(
                "SELECT set_config('app.tenant_id', %s, true),"
                " set_config('app.role_rank', %s, true)",
                (tenant_id, str(ROLE_RANK[role])),
            )
            yield conn


def search(conn, query_vec: list[float], k: int = 3):
    return conn.execute(
        "SELECT doc_id, body, embedding <=> %s::vector AS dist "
        "FROM chunks ORDER BY dist LIMIT %s",
        (str(query_vec), k),
    ).fetchall()
```

- `set_config` の第3引数 `true` は、現在のトランザクション内だけ有効にする指定である
- コネクションプールでも、値が次のリクエストに残らない
- `search` には `tenant_id` の条件がない。それでも他テナントは返らない
- テナントIDとロールは、認証済みトークンから取り出した値だけを渡す。リクエストボディの値は使わない

## 手順3：FastAPI から使う

```python:main.py
from fastapi import Depends, FastAPI
from db import tenant_conn, search

app = FastAPI()
DSN = "postgresql://app_user@localhost/app"


def current_user():
    # 実際は検証済みJWTからtenantとroleを取り出す
    return {"tenant": "tenant-a", "role": "viewer"}


@app.post("/search")
def do_search(vec: list[float], user=Depends(current_user)):
    with tenant_conn(DSN, user["tenant"], user["role"]) as conn:
        rows = search(conn, vec)
    return [{"doc_id": r[0], "dist": r[2]} for r in rows]
```

参照元の `doc_id` は、LLMの出力ではなくこの検索結果から組み立てるのが安全です。

## 動作確認

pytest で、別テナントを入れた状態から検索します。

```python:test_rls.py
import psycopg
from db import tenant_conn, search

ADMIN_DSN = "postgresql://postgres@localhost/app"
APP_DSN = "postgresql://app_user@localhost/app"


def seed():
    with psycopg.connect(ADMIN_DSN, autocommit=True) as c:
        c.execute("TRUNCATE chunks")
        c.execute(
            "INSERT INTO chunks(tenant_id,min_role,doc_id,body,embedding) VALUES"
            " ('tenant-a',1,'a-1','refund 30','[1,0,0]'),"
            " ('tenant-a',3,'a-2','salary','[1,0,0]'),"
            " ('tenant-b',1,'b-1','refund 90','[1,0,0]')"
        )


def test_isolation():
    seed()
    with tenant_conn(APP_DSN, "tenant-a", "viewer") as conn:
        ids = {r[0] for r in search(conn, [1, 0, 0], k=10)}
    assert ids == {"a-1"}


def test_unset_tenant_sees_nothing():
    seed()
    with psycopg.connect(APP_DSN) as conn:
        assert conn.execute("SELECT count(*) FROM chunks").fetchone()[0] == 0
```

3件とも埋め込みを同じにしています。距離で他テナントが落ちたのではなく、RLSで落ちたと確認するためです。2本目は、設定を忘れたときに全拒否になることを見ます。

## 落とし穴

- `postgres` などのスーパーユーザーで接続すると、RLS は効かない。テストでアプリ用ロールを使っているか確認する
- セット済み接続をトランザクション外で使うと、`set_config` の値が消える
- ANN インデックス（HNSW など）と RLS の組み合わせでは、フィルタ後の件数が k に満たないことがある。一般に、インデックスで先に近傍を取ってから行を絞るためである。件数不足は、実データで必ず確認する
- 管理用の取り込み処理は別ロールにし、権限と監査ログを分ける

## まとめ

- テナント分離はアプリのWHERE句ではなく、RLSでDBに持たせる
- テナントIDはトランザクション単位のセッション変数で渡す
- 設定漏れは全拒否に倒れるようにしておく
- 検証は、アプリ用ロールで、他テナントの近い文書を入れて行う

私なら本番では、この RLS を最後の防波堤とし、アプリ側のフィルタも残します。二重にしておくと、片方の不具合が漏えいに直結しません。
