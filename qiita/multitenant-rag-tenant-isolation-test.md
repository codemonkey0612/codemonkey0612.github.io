---
title: pgvectorのHNSWでテナント絞り込み後に0件になる問題を、iterative scanと件数テストで防ぐ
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
- validate: statistics (10%, 0.07%, 0.66%, 1%) but no source links: link the survey or study
-->

マルチテナントRAGでpgvectorのHNSWを使うと、`WHERE tenant_id = ...` を付けただけで検索結果が想定より少なくなることがあります。この記事では、その原因と、iterative index scanによる対処、件数を固定するテストまでをPythonで示します。

## 何が起きるのか

[pgvector公式README](https://github.com/pgvector/pgvector/blob/master/README.md)によると、近似インデックスでは絞り込みがインデックス走査の後に適用されます。READMEの例では、条件に合う行が全体の10%で `hnsw.ef_search` が既定の40なら、平均で4件しか残りません。

RAGでは、これが「資料に記載がありません」という誤った回答に直結します。件数が足りないとき、他テナントの文書で埋めて返すのは論外です。足りないなら足りないまま返すか、検索を続けて埋めるかの二択です。ここでは後者を扱います。

## 前提

- PostgreSQL＋pgvector 0.8.0以上（iterative scanは0.8.0から）
- Python 3.11以上、psycopg 3
- テーブルは `chunks(tenant_id uuid, embedding vector(1536), ...)` で、HNSWインデックス作成済み

テナント分離そのもの（RLSなど）は別の話なので、ここでは触れません。

## 手順1：iterative scanを有効にする

[pgvector公式README](https://github.com/pgvector/pgvector/blob/master/README.md)では、0.8.0から有効にすると、十分な結果が見つかるまでインデックスを追加で走査します。上限は `hnsw.max_scan_tuples`（READMEの記載では既定20,000）です。モードは次の2つです。

- `strict_order`：距離順を保つ
- `relaxed_order`：順序が多少前後してもよい代わりに、再現率を取りやすい

私なら、RAGの検索では最初に `strict_order` を選びます。上位のチャンクほどプロンプトの先頭に置く設計だと、順序が崩れると回答の揺れが読みにくくなるためです。速度が足りないと分かってから `relaxed_order` を検討します。

設定は接続に残らないよう、トランザクション内の `SET LOCAL` にします。コネクションプールで他のリクエストに設定が漏れません。

```python:search.py
import psycopg
from uuid import UUID


def vec_literal(v: list[float]) -> str:
    return "[" + ",".join(f"{x:.8f}" for x in v) + "]"


def search_chunks(
    conn: psycopg.Connection,
    tenant_id: UUID,
    query_vec: list[float],
    k: int = 5,
    max_scan_tuples: int = 20000,
) -> list[tuple]:
    with conn.transaction():
        conn.execute("SELECT set_config('app.tenant_id', %s, true)", (str(tenant_id),))
        conn.execute("SET LOCAL hnsw.iterative_scan = strict_order")
        # SET LOCALはパラメータ化できないため、int()で数値化して埋め込む
        conn.execute(f"SET LOCAL hnsw.max_scan_tuples = {int(max_scan_tuples)}")
        cur = conn.execute(
            """
            SELECT id, tenant_id, content
            FROM chunks
            WHERE tenant_id = %s
            ORDER BY embedding <=> %s::vector
            LIMIT %s
            """,
            (tenant_id, vec_literal(query_vec), k),
        )
        return cur.fetchall()
```

解説します。

- `set_config(..., true)` はRLS用のテナント設定で、トランザクション限り
- `SET LOCAL hnsw.iterative_scan` で、絞り込み後に件数が足りなければ走査を続ける
- `max_scan_tuples` は無限に走査しないための上限。上げるほど遅くなる可能性がある

## 手順2：小さいテナントは別扱いにする

iterative scanにも上限があります。上限に達すれば、そこで打ち切られます。条件に合う行が極端に少ないテナントでは、ほとんどの走査が無駄になります。

READMEは、絞り込む値が少数なら部分インデックス、多数ならパーティションを検討するよう案内しています。テナント数が多いSaaSでは、部分インデックスを全テナント分は作りにくいでしょう。私なら次の方針にします。

- 大きいテナント：HNSW＋iterative scan
- 小さいテナント：btreeの `tenant_id` で行を絞って、正確な距離計算（全件）
- 特大の顧客：パーティションや別DBを検討

「小さい」の閾値は、データ量とレイテンシを自分の環境で測って決めます。数字を先に決め打ちしないでください。

## 手順3：件数を固定するテストを書く

この問題は、動いているように見えるのが厄介です。エラーは出ず、ただ結果が少ないだけです。だから件数をテストにします。

```python:test_recall_count.py
import uuid
import pytest
from search import search_chunks


@pytest.mark.parametrize("rows_per_tenant", [20, 200])
def test_returns_k_rows_for_every_tenant(db, embed, rows_per_tenant):
    # 他テナントを大量に入れて、絞り込みが厳しい状況を作る
    noise = [uuid.uuid4() for _ in range(30)]
    target = uuid.uuid4()
    for t in noise:
        db.bulk_insert(t, n=1000)          # 投入ヘルパーは別途用意する
    db.bulk_insert(target, n=rows_per_tenant)

    rows = search_chunks(db.conn, target, embed("就業規則"), k=10)

    assert len(rows) == 10
    assert all(r[1] == target for r in rows)
```

ポイントは、ノイズ側を多く、対象テナントを少なくする点です。このテストではノイズが30テナント×1000行の30,000行で、対象は20行か200行です。対象の割合はこのテスト設計からの単純計算で、全体の約0.07%と約0.66%になり、どちらも1%未満です。ここまで絞り込みを厳しくすると、既定の設定では件数不足が起きやすいと考えられます。設定を外してこのテストが落ちることも、一度確認しておくとよいです。

## 確認方法

- `SET LOCAL` を外したときに、テストが落ちるか見る
- `EXPLAIN (ANALYZE)` で、インデックスが使われているか確認する
- 本番では、検索で返った件数が `k` 未満の割合をメトリクスにする

## 落とし穴

- `SET` を `LOCAL` なしで実行すると、プール内の接続に設定が残る
- `relaxed_order` は距離順が保証されないため、アプリ側で再ソートが要る場合がある
- 上限に達すると、件数が足りないまま返る。ゼロ件の扱いをアプリ側で決めておく
- 件数不足を、他テナントや権限外の文書で補う実装は絶対にしない

## まとめ

- 近似インデックスは絞り込みが後付けなので、テナント条件で件数が減る
- pgvector 0.8.0以降は、iterative scanで走査を続けられる
- 設定は `SET LOCAL` で、トランザクション内に閉じる
- 小さいテナントは正確検索に逃がす案を持つ
- 件数を固定するテストで、静かな劣化を検知する

私が関わったマルチテナントのRAG開発でも、権限と回答品質の両立が課題でした。分離の安全性と検索の再現率は別の問題なので、別々にテストするのが私の考えです。
