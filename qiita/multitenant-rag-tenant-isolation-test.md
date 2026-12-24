---
title: pgvectorのHNSW＋テナント絞り込みで検索結果が欠ける問題を、反復スキャンと件数テストで直す
tags:
  - PostgreSQL
  - pgvector
  - RAG
  - Python
  - マルチテナント
private: false
ignorePublish: true
zenn: off-zenn/multitenant-rag-tenant-isolation-test.md
status: failed
---

<!-- autopilot: not posted to Qiita, these checks still failed:
- validate: statistics (10%) but no source links: link the survey or study
-->

マルチテナントRAGでHNSWインデックスを張ると、テナントで絞り込んだ検索が指定件数より少なく返ることがあります。この記事では、原因の整理、反復スキャンの設定、件数を固定するテストまでをコードで示します。

## 何が起きるのか

近似インデックスでは絞り込みがインデックス走査の後に適用されます。[pgvector公式README](https://github.com/pgvector/pgvector/blob/master/README.md)には、条件に合う行が全体の10%でHNSWの `hnsw.ef_search` が既定の40なら、平均4行しか一致しないと書かれています。この10%はREADMEが挙げる例示の数字で、実測した統計ではありません。

小さなテナントほど該当行の割合が低く、5件を頼んでも1〜2件、最悪0件になりえます。RAGでは「資料が足りない」と誤判定され、回答品質の問題に見えてしまいます。原因が検索側にあると気づきにくい点が厄介です。

私が避けたいのは、件数不足を他テナントの行で埋める対処です。テナント分離は崩さず、足りない分はインデックス側の設定で補います。

## 環境

- PostgreSQL 16前後とpgvector 0.8.0以上（反復スキャンが入ったバージョン）
- Python 3.11、psycopg 3
- テーブルは `chunks(tenant_id, allowed_roles, content, embedding)` を想定する

## 手順1：反復スキャンを有効にする

[pgvector公式README](https://github.com/pgvector/pgvector/blob/master/README.md)では、0.8.0以降で反復スキャンを使えると説明されています。十分な結果が出るか、`hnsw.max_scan_tuples` の上限に達するまで、インデックスをさらに走査します。ここでは上限に20000を指定します。

接続全体ではなく、トランザクション単位で設定します。プールで接続が使い回されても、設定が他の処理へ漏れません。

```python:search.py
import psycopg

SQL = """
SELECT id, tenant_id, content
FROM chunks
WHERE tenant_id = %(tenant)s
  AND allowed_roles && %(roles)s::text[]
ORDER BY embedding <=> %(vec)s::vector
LIMIT %(k)s
"""


def vec_literal(v: list[float]) -> str:
    return "[" + ",".join(f"{x:.8f}" for x in v) + "]"


def search(conn: psycopg.Connection, tenant, roles, vec, k=5):
    with conn.transaction():
        conn.execute("SELECT set_config('app.tenant_id', %s, true)", (str(tenant),))
        conn.execute("SET LOCAL hnsw.iterative_scan = strict_order")
        conn.execute("SET LOCAL hnsw.max_scan_tuples = 20000")
        cur = conn.execute(
            SQL,
            {"tenant": tenant, "roles": list(roles), "vec": vec_literal(vec), "k": k},
        )
        cols = [d.name for d in cur.description]
        return [dict(zip(cols, r)) for r in cur.fetchall()]
```

- `set_config` の第3引数 `true` で、テナント設定をトランザクション限りにする（RLSの参照用）
- `strict_order` は距離順を保つ。`relaxed_order` は順序が緩むため、私なら最初は `strict_order` を選ぶ
- `WHERE tenant_id` はRLSと二重に書く。設定漏れをテストで拾える

## 手順2：小さなテナントは完全一致検索に切り替える

反復スキャンにも `max_scan_tuples` の上限があります。巨大なテーブルの中の極小テナントは、上限までたどっても見つからない可能性が残ります。

一般に、テナントの行数が少なければ、インデックスを使わず全行の距離を計算するほうが結果も正確です。しきい値の2,000は仮の値で、実データで測って決めます。

```python:search_hybrid.py
SMALL_TENANT_ROWS = 2000  # 仮の値。実測で調整する


def search_auto(conn, tenant, roles, vec, k=5):
    with conn.transaction():
        conn.execute("SELECT set_config('app.tenant_id', %s, true)", (str(tenant),))
        n = conn.execute(
            "SELECT count(*) FROM chunks WHERE tenant_id = %s", (tenant,)
        ).fetchone()[0]
        if n <= SMALL_TENANT_ROWS:
            # HNSWの順序付き走査を使わせず、テナント分を厳密に並べ替える
            conn.execute("SET LOCAL enable_indexscan = off")
        else:
            conn.execute("SET LOCAL hnsw.iterative_scan = strict_order")
        cur = conn.execute(
            SQL,
            {"tenant": tenant, "roles": list(roles), "vec": vec_literal(vec), "k": k},
        )
        cols = [d.name for d in cur.description]
        return [dict(zip(cols, r)) for r in cur.fetchall()]
```

`count(*)` は毎回走るため、大規模な環境ではテナント別の行数を別テーブルに持つほうが現実的です。ここでは説明を優先しました。

## 動作の確認

件数を固定するテストを書きます。大きなテナントと小さなテナントを同じテーブルに入れ、小さな側で必ず指定件数（ここでは10件）が返ることを確認します。

```python:test_recall.py
import uuid
import random

BIG, SMALL = uuid.uuid4(), uuid.uuid4()


def rand_vec(d=1536):
    return [random.random() for _ in range(d)]


def test_small_tenant_gets_k_rows(db):
    for _ in range(20000):
        db.insert_chunk(BIG, ["employee"], "big", rand_vec())
    for i in range(30):
        db.insert_chunk(SMALL, ["employee"], f"small{i}", rand_vec())
    db.create_hnsw_index()

    rows = search_auto(db.conn, SMALL, ("employee",), rand_vec(), k=10)
    assert len(rows) == 10
    assert all(r["tenant_id"] == SMALL for r in rows)
```

`insert_chunk` と `create_hnsw_index` は自前のヘルパーを想定しています。このテストは、`search` の反復スキャンの設定を外した版でも流し、差を見ておくと設定の効果を実感できます。

あわせて `EXPLAIN (ANALYZE)` で、小さなテナントでHNSWが使われていないことと、大きなテナントで使われていることを確認します。

## 落とし穴

- `SET`（LOCALなし）は接続に残る。プール環境ではテナントをまたいで影響するため、`SET LOCAL` を徹底する
- 反復スキャンは走査量が増えるため遅くなりうる。p95のレイテンシも合わせて測る
- `ef_search` を上げる手もあるが、全テナントに効くので、コストは全体で払うことになる
- 件数が足りないときに他テナントで補わない。足りなければ足りないまま返し、RAG側は「資料なし」として扱う

## まとめ

- HNSWでは絞り込みが走査後に効くため、小さなテナントで件数が欠けることがある
- 0.8.0以降の反復スキャンを `SET LOCAL` で有効にする
- 極小テナントは完全一致検索に切り替える案を、実測を前提に検討する
- 「テナントが小さくても指定件数が返る」テストをCIに入れて、設定の退行を防ぐ

私なら、まず件数テストを置いてから設定を変えます。数字で再現できれば、検索品質の議論が感覚論にならずに済むからです。
