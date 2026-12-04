---
title: pgvectorのHNSW＋権限フィルタで件数が減る問題をiterative scanで直す
tags:
  - PostgreSQL
  - pgvector
  - rag
  - Python
private: false
updated_at: '2026-12-04T09:00:22+09:00'
id: a16fcd39a3d5bd7167b0
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
権限やテナントで絞り込むRAGでは、pgvectorのHNSWインデックスが要求した件数より少ない行しか返さないことがあります。この記事では、その原因と `hnsw.iterative_scan` による対処、そして「件数不足」を検知するテストまでを、動くコードで示します。

## 起きること

権限条件をWHERE句に入れて、権限外の文書を最初から検索対象にしない。この設計自体は正しいです。ただし近似インデックスでは別の落とし穴があります。

[pgvectorのドキュメント(pgEdge)](https://docs.pgedge.com/pgvector/v0-8-0/iterative-index-scans/)によると、近似インデックスを使うクエリでは絞り込みがインデックスを走査した後に適用されます。そのため返る行数が減ることがあります。0.8.0以降は反復スキャンを有効にすると、必要な件数が集まるまでインデックスを追加で走査できます。

RAGでは、これが「権限が厳しいロールほど『見つかりません』が増える」という症状になります。LLMの品質ではなく、検索の取りこぼしが原因です。

## 環境

- PostgreSQL＋pgvector 0.8.0以上
- Python 3.11以上、psycopg 3
- インデックスは `hnsw`（コサイン距離）

pgvectorのバージョンは `SELECT extversion FROM pg_extension WHERE extname = 'vector';` で確認できます。

## 対処：トランザクション内で反復スキャンを有効にする

設定はグローバルではなく、検索トランザクション内に限定します。他のベクトル検索クエリの挙動を変えないためです。

```python:retrieval.py
from psycopg import AsyncConnection

SEARCH_SQL = """
SELECT id, document_id::text, content,
       embedding <=> %(qvec)s::vector AS distance
FROM chunks
WHERE tenant_id = %(tenant_id)s
  AND allowed_roles && %(roles)s::text[]
ORDER BY embedding <=> %(qvec)s::vector
LIMIT %(k)s
"""


async def search(conn: AsyncConnection, tenant_id, roles, qvec: str, k: int = 5):
    if not roles:
        return []
    async with conn.transaction():
        async with conn.cursor() as cur:
            # このトランザクションの中だけ有効
            await cur.execute("SET LOCAL hnsw.iterative_scan = relaxed_order")
            await cur.execute("SET LOCAL hnsw.max_scan_tuples = 20000")
            await cur.execute(
                SEARCH_SQL,
                {"qvec": qvec, "tenant_id": tenant_id,
                 "roles": list(roles), "k": k},
            )
            return await cur.fetchall()
```

各行の意味です。

- `SET LOCAL` はトランザクション終了で元に戻る。接続プールを使う場合も、設定が次のリクエストに残らない
- `relaxed_order` は反復スキャンのモードである。厳密な距離順を求めるなら `strict_order` もある
- `hnsw.max_scan_tuples` は走査の上限である。[Crunchy Dataの解説](https://www.crunchydata.com/blog/hybrid-vector-search)では、上限に達するとLIMITより少ない行が返りうると説明されている

### relaxed_orderの順序に注意

relaxed_orderでは、結果が厳密な距離順にならないことがあります。上のドキュメントには、必要なら外側で並べ直すパターンが載っています。マテリアライズしたCTEの結果を、外側で距離順に並べ替える方法です。私ならRAGの上位の検索結果は並べ直して使います。プロンプトに入れる順序が揺れると、出典番号の安定性にも響くからです。

## 上限は「崖を遠ざける」だけ

反復スキャンを入れても、問題が消えるわけではありません。[ある検証記事(dev.to)](https://dev.to/ji_ai/pgvector-hnsw-filtering-my-rag-asked-for-10-rows-and-got-0-3fie)も、崖が遠くなるだけだと整理しています。該当する行が全体のごく一部のテナントでは、上限に達して件数が足りない場合があります。

その場合の選択肢は次のとおりです。

- テナント単位のパーティションや部分インデックスで、母集団そのものを小さくする
- 該当行が少ないなら、インデックスを使わない正確な検索に切り替える
- 取得件数を多めにして、SQLで絞り込む

どれを選ぶかは、テナントの規模分布で決まります。私なら小規模テナントが多いか、巨大テナントが少数かを先に調べます。

## 動作確認：件数不足を検知するテスト

設定を入れたら、効いているかを自分のデータで確かめます。最も権限が狭いロールで、要求した件数が返るかを検査します。

```python:test_recall_count.py
import pytest

K = 10


@pytest.mark.asyncio
@pytest.mark.parametrize("tenant,roles", [
    ("small_tenant", ["guest"]),     # 文書が少ないテナント
    ("large_tenant", ["admin"]),
])
async def test_returns_k_rows(conn, tenant_id_of, qvec, tenant, roles):
    from retrieval import search
    rows = await search(conn, tenant_id_of(tenant), roles, qvec, k=K)
    # 権限内の文書がK件以上ある前提のテストデータを用意しておく
    assert len(rows) == K
```

`conn`、`tenant_id_of`、`qvec` はテスト用のfixtureです。各自の環境で用意してください。大事なのは、テストデータ側に「権限内の文書がK件以上ある」ことを保証しておく点です。そうしないと、件数不足の原因が切り分けられません。

さらに `EXPLAIN (ANALYZE)` で、インデックススキャンが何回走ったかを見る方法もあります。設定の有無で比べると効果を確認できます。

## 本番での注意

- 反復スキャンを有効にすると、走査量が増えてレイテンシが伸びる場合がある。p95を必ず計測する
- 件数がK未満のクエリはログに出す。ユーザーより先に自分たちが気づくためである
- 件数不足を「情報なし」と解釈して回答を控える実装だと、取りこぼしが静かに品質を落とす。控えた理由が「検索ゼロ件」なら、メトリクスで分けて数える
- 権限条件を外して件数を稼ぐ対処は、絶対にしない。件数が足りないときは、母集団かインデックスの設計で解決する

## まとめ

- 権限で事前に絞ると、HNSWの絞り込みが後段になり件数が減ることがある
- pgvector 0.8.0以降は `hnsw.iterative_scan` を `SET LOCAL` で有効にする
- `max_scan_tuples` の上限は残るので、小さいテナントにはパーティションや正確な検索も検討する
- 最も狭い権限でK件返るかをテストし、K未満をログで監視する

権限による絞り込みは安全性の話として語られがちです。ただ、検索の件数という品質の面からも確認しておくと、後から困りません。
