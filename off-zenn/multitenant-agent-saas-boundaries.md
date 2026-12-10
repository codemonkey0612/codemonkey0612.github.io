---
title: AIエージェント基盤にエージェントを足し続けられる構成にした話：マルチテナントSaaSで私が分けた3つの境界
emoji: 🧱
type: tech
topics:
  - ai
  - rag
  - fastapi
  - architecture
  - saas
published: true
published_at: 2026-12-12 09:00
---

企業ごとにデータも権限も業務フローも違うAIエージェントSaaSでは、最初にどこへ境界線を引くかで、その後の拡張コストがほぼ決まります。私なら「データ・権限」「RAG/LLM連携と観測」「品質評価」の3つに分けます。この記事では、案件で実際に行ったことと、一般論や「私ならこうする」を分けて書きます。マルチテナントのAI基盤を設計する方や、エージェントを増やし続ける前提のプロダクトを任された方向けです。

## 案件の状況

対象は、中堅IT企業向けのAIエージェント・マルチテナントSaaSです。期間は2024年4月から2026年7月で、体制は7名でした（PM1・AIエンジニア2・バックエンド2・フロントエンド1・インフラ1）。私はAIエンジニア兼テックリードとして、次の領域を担当しました。

- アーキテクチャ設計
- RAG構築とLLM連携
- API・DB設計
- マルチテナント化とクラウド構築
- コードレビュー

スタックは Python / FastAPI、Next.js / TypeScript、OpenAI API、PostgreSQL、AWS、Docker です。

課題は次の2点でした。

- 企業ごとに異なるデータ構造・権限・業務フローに対応しながら、情報漏えいを防ぐ。
- AIの回答品質・速度・運用コストを両立する。

品質・速度・コストは互いにトレードオフです。精度を上げようと検索件数やモデルを増やせば、遅くなりコストも増えます。そのため「何を測って、何を固定するか」を先に決める必要がありました。

## 最初の課題：漏えいを防ぎつつ拡張できるか

AIエージェントSaaSで最も怖いのは、A社の文書がB社への回答に混ざることです。LLMは渡された文脈を区別なく使うため、混入は検索の段階で防ぐしかありません。プロンプトで「他社の情報は出さないで」と頼む方法は、防御になりません。

一方で、拡張性も要ります。エージェントを足すたびに、権限チェックや検索のコードを各エージェントが個別に持つ構成だと、漏れが必ず出ます。

ここから導いた方針は、次のとおりです。これは私の設計の考え方で、案件の事実というより一般論として読んでください。

- 安全性は、エージェントの外側（基盤側）で強制する。
- エージェントは、基盤が許した範囲の情報しか見られない。
- 品質は、エージェントごとに測れるようにする。

この3点がそのまま、3つの境界になります。

## 境界1：企業単位のデータ分離とロール別権限

案件では、企業単位のデータ分離とロール別権限を実装し、API認証も整えました。以降のコードは、この考え方を示すための簡略な例です。実際の案件のコードではありません。

### 分離の単位を決める

テナント分離には大きく3通りあります。一般論としては次のとおりです。

- 企業ごとにDB（またはスキーマ）を分ける。
- 全企業が同じテーブルを共有し、行に `tenant_id` を持たせる。
- 両者の混在。

分離は強くなりますが、企業数が増えると運用負荷とコストが上がります。共有テーブル方式は運用が楽な反面、クエリの書き忘れが漏えいに直結します。私なら共有テーブル方式を選ぶ場合、アプリの書き忘れをDB側で止める仕組みを必ず併用します。PostgreSQL なら行レベルセキュリティ（RLS）が候補です。

### RLS の例

たとえば、文書チャンクのテーブルを次のように作ります。pgvector 拡張を使う前提です。

```sql:schema.sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE document_chunks (
    id          bigserial PRIMARY KEY,
    tenant_id   uuid NOT NULL,
    document_id uuid NOT NULL,
    min_role    text NOT NULL DEFAULT 'member',
    content     text NOT NULL,
    source_url  text,
    embedding   vector(1536) NOT NULL
);

CREATE INDEX ON document_chunks (tenant_id);

ALTER TABLE document_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_chunks FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON document_chunks
    USING (tenant_id = current_setting('app.tenant_id')::uuid);
```

ポイントは3つです。

- `tenant_id` を全行に持たせ、ポリシーで現在のテナントに限定する。
- `FORCE ROW LEVEL SECURITY` で、テーブル所有者にも適用する。
- アプリは所有者や superuser ではない専用ロールで接続する。superuser はRLSを素通りするためである。

### リクエストごとにテナントを設定する

テナントIDは、認証済みのトークンから取り、リクエストのトランザクション内で設定します。クライアントが送るパラメータを信用してはいけません。

```python:db.py
from typing import AsyncIterator
from dataclasses import dataclass
import asyncpg
from fastapi import Depends, HTTPException, Request

@dataclass
class Principal:
    tenant_id: str
    user_id: str
    role: str  # "admin" | "member" | "viewer" など

async def get_principal(request: Request) -> Principal:
    # 実際にはJWTを検証し、署名済みクレームから取り出す
    claims = getattr(request.state, "claims", None)
    if not claims:
        raise HTTPException(status_code=401)
    return Principal(claims["tenant_id"], claims["sub"], claims["role"])

async def tenant_conn(
    request: Request,
    principal: Principal = Depends(get_principal),
) -> AsyncIterator[asyncpg.Connection]:
    pool: asyncpg.Pool = request.app.state.pool
    async with pool.acquire() as conn:
        async with conn.transaction():
            # 第3引数 true でトランザクション内のみ有効
            await conn.execute(
                "SELECT set_config('app.tenant_id', $1, true)",
                principal.tenant_id,
            )
            yield conn
```

`set_config` の第3引数を `true` にすると、設定はトランザクションの終了で消えます。コネクションプールで設定が次のリクエストに残る事故を防げます。

### ロール別権限は検索条件に入れる

テナント分離はDBで止め、ロールによる絞り込みは検索クエリに明示します。ロールの序列は、たとえば次のように数値化します。

```python:retrieval.py
ROLE_RANK = {"viewer": 0, "member": 1, "admin": 2}

async def search_chunks(conn, principal, query_embedding, top_k=5):
    rows = await conn.fetch(
        """
        SELECT id, document_id, content, source_url
        FROM document_chunks
        WHERE (CASE min_role
                 WHEN 'viewer' THEN 0
                 WHEN 'member' THEN 1
                 ELSE 2 END) <= $2
        ORDER BY embedding <=> $1::vector
        LIMIT $3
        """,
        str(query_embedding),
        ROLE_RANK[principal.role],
        top_k,
    )
    return rows
```

権限で絞ってから類似度順に並べる点が重要です。取得後にフィルタすると、権限のない文書で上位が埋まり、回答に使える文脈が足りなくなります。

### 企業ごとの差は設定に逃がす

データ構造や業務フローの違いは、コードの分岐ではなくテナント設定で吸収するのが定石です。私なら、取り込み時のメタデータのマッピングやエージェントの有効化を、テナント設定テーブルに持たせます。`if tenant == "A社"` のような分岐は、増えるほど壊れます。

## 境界2：RAG・LLM連携と参照元表示・ログ・エラー監視

案件では、文書のインデックス化とベクトル検索、RAG回答生成を実装しました。あわせて回答の参照元表示、ログ管理、エラー監視も整備しました。この境界の狙いは、LLMまわりを一箇所に閉じ込めて、観測できるようにすることです。

### エージェントが呼ぶ入口を一つにする

私ならエージェントに、DBもLLMクライアントも直接触らせません。基盤が提供する次のようなインターフェースだけを使わせます。

```python:platform.py
from dataclasses import dataclass
import logging
import time
import uuid

logger = logging.getLogger("platform.rag")

@dataclass
class Answer:
    text: str
    sources: list[dict]  # 参照元表示に使う
    request_id: str

async def answer_with_rag(conn, principal, embedder, llm, question: str) -> Answer:
    request_id = str(uuid.uuid4())
    started = time.perf_counter()
    try:
        emb = await embedder(question)
        chunks = await search_chunks(conn, principal, emb)
        context = "\n\n".join(
            f"[{i + 1}] {c['content']}" for i, c in enumerate(chunks)
        )
        text = await llm(question=question, context=context)
        sources = [
            {"no": i + 1, "document_id": str(c["document_id"]),
             "url": c["source_url"]}
            for i, c in enumerate(chunks)
        ]
        return Answer(text, sources, request_id)
    except Exception:
        logger.exception(
            "rag_failed",
            extra={"request_id": request_id, "tenant_id": principal.tenant_id},
        )
        raise
    finally:
        logger.info(
            "rag_done",
            extra={
                "request_id": request_id,
                "tenant_id": principal.tenant_id,
                "latency_ms": int((time.perf_counter() - started) * 1000),
            },
        )
```

ここでの要点は次のとおりです。

- 検索は必ず `search_chunks` を通るので、テナント分離とロール絞り込みを迂回できない。
- 回答と一緒に参照元（文書ID・URL）を返す。UIで出典を見せれば、利用者が根拠を確認できる。
- `request_id` と `tenant_id` を全ログに付け、問い合わせ時に追跡できるようにする。
- 所要時間をログに残し、速度劣化を数値で見る。

### ログに入れるもの、入れないもの

一般論として、質問文や回答本文は機微情報を含みえます。私なら、ログには ID・件数・所要時間・トークン数などのメタ情報を中心に残します。本文を保存するなら、保持期間とアクセス権を決めたうえで、テナント単位で扱います。

### エラー監視

LLM連携には、タイムアウト、レート制限、空の検索結果といった失敗が付きものです。エラーは「検索」「生成」「外部API」のように原因の層で分類して集計すると、対処の優先順位が付けやすくなります。回答できないときは、推測で答えず「該当する情報が見つかりません」と返す設計にします。

## 境界3：評価用データセットでの品質検証

案件では、評価用データセットでの品質検証も整備しました。エージェントや企業別機能を足し続けると、変更のたびに既存の回答品質が変わりえます。目で確認するだけでは追いつきません。

### データセットの形

私なら、1件を次の形式で管理します。

```json:eval/cases.jsonl
{"id": "q001", "tenant": "demo", "role": "member", "question": "経費精算の締め日はいつですか", "expected_doc_ids": ["doc-expense-01"], "must_not_doc_ids": ["doc-hr-secret-01"]}
```

- `expected_doc_ids`：検索で拾えてほしい文書である。
- `must_not_doc_ids`：そのロールには見えてはいけない文書である。権限の回帰テストになる。

### 検索の評価を自動化する

回答文の採点は難しい一方、検索が正しい文書を返したかは機械的に測れます。まずここから始めるのが現実的です。

```python:eval/run_eval.py
import json

async def run(conn_factory, embedder, path="eval/cases.jsonl"):
    hit, leaks, total = 0, 0, 0
    with open(path, encoding="utf-8") as f:
        for line in f:
            case = json.loads(line)
            total += 1
            async with conn_factory(case["tenant"], case["role"]) as (conn, p):
                emb = await embedder(case["question"])
                rows = await search_chunks(conn, p, emb, top_k=5)
            got = {str(r["document_id"]) for r in rows}
            if got & set(case["expected_doc_ids"]):
                hit += 1
            if got & set(case.get("must_not_doc_ids", [])):
                leaks += 1
    print(f"hit_rate={hit / total:.2f} leaks={leaks} total={total}")
    assert leaks == 0, "権限外の文書が検索結果に含まれています"
```

`leaks` が1件でもあればCIを落とします。ヒット率は、閾値を決めて下回ったら失敗にします。閾値は固定値を決め打ちせず、最初の計測値を基準に運用で調整します。

### 速度とコストも同じ表に載せる

品質だけを見ると、モデルや検索件数を増やす方向に偏ります。私なら評価実行のたびに、平均レイテンシと1回あたりのトークン消費も記録します。品質・速度・コストを同じ表で比べれば、トレードオフの判断が議論しやすくなります。

## 結果

この案件では、複数企業が安全に使えるAI業務基盤を構築し、社内情報検索と問い合わせ対応を効率化しました。AIエージェントの追加や企業別の機能拡張にも対応できる構成にしています。

ここで書ける事実は、これだけです。効率化の数値は案件の記録にないため、ここには書きません。

## 同じ課題に直面したら最初にやること

ここからは一般論と、私ならこうするという話です。

1. テナントの分離単位を決める。まず分離の強さと運用負荷のどちらを優先するかを決める。
2. テナントIDを、認証済みの情報からしか取らない。クライアントの入力は信用しない。
3. 分離はDBなど基盤側で強制する。アプリの書き忘れが起きても止まる構成にする。
4. エージェントの入口を一つにする。検索とLLM呼び出しは基盤のAPIを通す。
5. 参照元表示とログを最初から入れる。後付けは、データモデルの変更を伴い高くつく。
6. 評価データセットを、エージェント1個目の時点で作る。権限の漏れを検知する `must_not` ケースも入れる。
7. 企業ごとの差は設定で持つ。コードの分岐にしない。

## 落とし穴

- コネクションプールとテナント設定：リクエスト単位で設定を確実に破棄しないと、別テナントの設定が残る。
- superuser や所有者での接続：RLSが効かないので、アプリ用ロールを分ける。
- 取得後フィルタ：権限で絞る前に件数を切ると、回答品質が落ちる。
- キャッシュ：回答や埋め込みのキャッシュキーにテナントとロールを含めないと、漏えい経路になる。
- 評価データの陳腐化：文書が更新されたら、期待する文書IDも見直す。

## まとめ

私なら分ける境界は、データ・権限、RAG/LLM連携と観測、品質評価の3つです。安全性は基盤で強制し、エージェントは許された範囲で動き、品質は数値で測ります。この分担が決まっていれば、エージェントを足しても企業別に拡張しても、判断の軸がぶれません。

---

私は「生成AI・ChatGPT業務アプリ開発」をお仕事としてお受けしています。マルチテナントでの安全なデータ分離やRAG基盤、評価の仕組みづくりは、この記事で書いた内容そのものが活きる領域です。
→ [生成AI・ChatGPT業務アプリ開発について](https://shanaiai.com/services/ai-apps/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
