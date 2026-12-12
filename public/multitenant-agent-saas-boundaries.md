---
title: pgvectorのHNSW検索で権限絞り込み後に件数が減る問題をiterative scanで直す
tags:
  - PostgreSQL
  - pgvector
  - rag
  - FastAPI
  - Python
private: false
updated_at: '2026-12-12T09:00:16+09:00'
id: 8f2f6c15ff2b9dc158a8
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
マルチテナントのRAGで、テナントやロールで絞り込むと、top_k=5のはずが2件しか返らないことがあります。この記事では、pgvectorのHNSWインデックスで起きる原因と、iterative scanで直す手順をまとめます。再現と確認のコードも付けます。

## 前提

- PostgreSQL と pgvector 0.8.0 以降（iterative scan が入ったバージョン）
- Python 3.11 以降、asyncpg
- 文書チャンクのテーブルに `tenant_id` と `min_role` があり、`embedding` にHNSWインデックスを張っている

私はテックリードとして、企業単位のデータ分離とRAG回答生成を備えたマルチテナントSaaSの設計に関わりました。ただ、以下のコードと数値はこの記事用の簡略な例であり、案件のものではありません。

## 何が起きているのか

[pgvectorの公式ドキュメント(pgEdge版)](https://docs.pgedge.com/pgvector/v0-8-0/iterative-index-scans/)によると、近似インデックスでは、絞り込みがインデックスを走査した後に適用されます。そのため、条件付きのクエリは返す件数が減ることがあります。

テナント分離やロール絞り込みは、まさにこの条件付きクエリです。インデックスが返した候補の多くが他テナントの行だと、フィルタで落ちて数件しか残りません。

厄介なのは、エラーにならないことです。回答に使える文脈が減り、品質だけが静かに落ちます。

## 再現する

小さなテーブルで、テナントAを少数派にして再現します。

```sql:repro.sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE chunks (
    id        bigserial PRIMARY KEY,
    tenant_id int NOT NULL,
    embedding vector(3) NOT NULL
);

-- テナント1は全体の1%、テナント2が99%
INSERT INTO chunks (tenant_id, embedding)
SELECT CASE WHEN g % 100 = 0 THEN 1 ELSE 2 END,
       ARRAY[random(), random(), random()]::vector
FROM generate_series(1, 50000) AS g;

CREATE INDEX ON chunks USING hnsw (embedding vector_l2_ops);

-- iterative scan なし（既定）
SELECT count(*) FROM (
  SELECT id FROM chunks
  WHERE tenant_id = 1
  ORDER BY embedding <-> '[0.5,0.5,0.5]'
  LIMIT 10
) t;
```

テナント1の行は500件あるのに、返る件数が10に届かない場合があります。環境や乱数で変わるため、何度か試してください。

## 直し方：iterative scan を有効にする

公式ドキュメントでは、0.8.0 から反復スキャンを使えます。十分な件数が見つかるまで、インデックスの走査を自動で広げます。上限は `hnsw.max_scan_tuples` です。

```sql:fix.sql
BEGIN;
SET LOCAL hnsw.iterative_scan = strict_order;

SELECT id FROM chunks
WHERE tenant_id = 1
ORDER BY embedding <-> '[0.5,0.5,0.5]'
LIMIT 10;
COMMIT;
```

`strict_order` は距離順を厳密に保ちます。`relaxed_order` は順序が少しずれる代わりに、再現率が上がります。relaxed でも、MATERIALIZED なCTEで包めば最終的に厳密な順序へ戻せます。

私ならRAGでは `relaxed_order` から試し、並べ替えはアプリ側かCTEで行います。LLMに渡す文脈では、順位の微差より取りこぼしのほうが痛いからです。

## アプリに組み込む

`SET LOCAL` はトランザクション内だけ有効です。テナント設定を `set_config(..., true)` で入れている構成なら、同じトランザクションに足せます。

```python:retrieval.py
import asyncpg

async def search_chunks(
    conn: asyncpg.Connection,
    tenant_id: int,
    query_vec: list[float],
    top_k: int = 5,
) -> list[asyncpg.Record]:
    # 呼び出し側が conn.transaction() の中で呼ぶ前提
    await conn.execute("SET LOCAL hnsw.iterative_scan = relaxed_order")
    vec = "[" + ",".join(map(str, query_vec)) + "]"
    return await conn.fetch(
        """
        SELECT id, tenant_id
        FROM chunks
        WHERE tenant_id = $1
        ORDER BY embedding <-> $2::vector
        LIMIT $3
        """,
        tenant_id, vec, top_k,
    )
```

接続プールを使う場合、`SET LOCAL` なら設定が次のリクエストに残りません。セッション全体への `SET` は避けてください。

## 効いているか確認する

件数が足りているかを、テストで固定します。

```python:test_retrieval.py
import pytest

@pytest.mark.asyncio
async def test_returns_top_k_for_small_tenant(pool):
    async with pool.acquire() as conn:
        async with conn.transaction():
            rows = await search_chunks(conn, 1, [0.5, 0.5, 0.5], top_k=10)
    assert len(rows) == 10
    assert all(r["tenant_id"] == 1 for r in rows)
```

2つ目の assert も大事です。件数を増やす設定が、他テナントの行を混ぜていないことを確かめます。分離はWHEREやRLSの役目で、iterative scanは取りこぼしを減らすだけです。

`EXPLAIN (ANALYZE)` も有用です。[dbi servicesの解説](https://www.dbi-services.com/blog/pgvector-a-guide-for-dba-part-2-indexes-update-march-2026/)では、反復スキャンの有無で Index Searches の回数が変わる例が載っています。

## 落とし穴

- 設定の範囲：`SET LOCAL` はトランザクション外では効かない。autocommit で呼ぶと設定が消える。
- 上限：`hnsw.max_scan_tuples` に達すると走査は止まる。極端に小さいテナントでは top_k に届かないまま。
- 速度：走査が広がるぶん遅くなる。テナントごとの件数分布でレイテンシも測る。
- RLSとの関係：RLSのポリシーも実行計画上は条件として働くと私は理解している。ただし挙動はバージョンで変わりえるため、手元で `EXPLAIN` を確認する。
- 極端に小さいテナント：数百件程度なら、インデックスを使わず `tenant_id` で絞って全件を距離計算するほうが速く確実なこともある。

## まとめ

絞り込み付きのHNSW検索は、エラーなしで件数が減ります。pgvector 0.8.0 以降の iterative scan を `SET LOCAL` で有効にします。私なら、件数と混入の両方をテストで固定します。まずは、一番小さいテナントで top_k が埋まるかを確かめてください。
