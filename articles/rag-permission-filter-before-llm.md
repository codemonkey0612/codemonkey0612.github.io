---
title: RAGの検索結果を「権限で絞ってから」LLMに渡す：マルチテナントSaaSで私が採る実装順
emoji: 🔐
type: tech
topics:
  - rag
  - security
  - python
  - fastapi
  - llm
published: true
published_at: 2026-12-04 09:00
---

ロール別の権限があるRAGでは、検索結果を権限で落とすのではなく、検索クエリの段階で権限条件を入れます。私はこの順序を基本にしています。理由は、権限外の文書が一度でも検索結果やプロンプトに入る経路を作らないためです。マルチテナントSaaSでRAGを作っているバックエンドエンジニア向けに、FastAPIとPostgreSQL（pgvector）での実装順とテストの組み込み方を示します。

## なぜ「検索してから権限で落とす」は危ないのか

よくある実装は、ベクトル検索で上位の数件を取り、アプリ側でユーザーの権限を確認して落とす方式です。動きはしますが、私は次の理由で避けます。

- 落とす処理を一箇所でも忘れると、そのまま漏えいになる。たとえば要約用や再ランキング用の別経路を後から足したときに起きやすい
- 取得した上位の件数のうち権限外が多いと、残る件数が減って回答品質が落ちる。権限が厳しいロールほど「見つからない」が増える
- 権限外の文書が検索層やアプリのメモリ、ログに載る。意図しない場所に機密が残る
- 検索スコアの順位や件数の差から、存在しない文書の有無を推測される余地が残る

特に二つ目は、セキュリティだけでなく品質の問題でもあります。権限で絞った母集団の中で上位の件数を取るほうが、検索としても素直です。

## 前提：企業単位の分離とロール別権限の構成

私が関わったマルチテナントSaaS開発（中堅IT企業向けAIエージェント基盤、PostgreSQL・FastAPI構成）では、企業単位のデータ分離とロール別権限を実装し、参照元表示、ログ管理、評価用データセットでの検証も整備しました。以降のコードは、その種の構成を一般化して書き直した例です。実際のコードそのものではありません。

前提とする構成は次のとおりです。

- テナント（企業）IDは、認証トークンから決める。リクエストのボディやクエリは信用しない
- 文書の各チャンクに、tenant_idと、閲覧を許可するロールの配列を持たせる
- ユーザーは複数ロールを持てる。許可ロールと一つでも重なれば閲覧可とする

スキーマの例です。

```sql:schema.sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE chunks (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid    NOT NULL,
  document_id   uuid    NOT NULL,
  title         text    NOT NULL,
  content       text    NOT NULL,
  allowed_roles text[]  NOT NULL,
  embedding     vector(1536) NOT NULL
);

CREATE INDEX chunks_tenant_idx ON chunks (tenant_id);
CREATE INDEX chunks_roles_idx  ON chunks USING gin (allowed_roles);
CREATE INDEX chunks_vec_idx
  ON chunks USING hnsw (embedding vector_cosine_ops);
```

tenant_idを各チャンクに持たせるのは、JOINなしで一つのクエリ内で絞れるようにするためです。許可ロールが空の配列なら、誰にも見えません。デフォルトで閉じる設計にしておくと、登録漏れが漏えいではなく「見えない」側に倒れます。

## 検索前に絞る：クエリ条件へ権限を渡すFastAPIの実装

### 認証済みの主体を作る

権限情報は、依存関数で検証済みトークンから作ります。ここでは検証部分を省略した最小の形です。

```python:auth.py
from dataclasses import dataclass
from uuid import UUID
from fastapi import Depends, Header, HTTPException


@dataclass(frozen=True)
class Principal:
    user_id: str
    tenant_id: UUID
    roles: tuple[str, ...]


def verify_token(token: str) -> dict:
    """署名・有効期限・issuerを検証してクレームを返す（実装は環境依存）。"""
    raise NotImplementedError


async def get_principal(authorization: str = Header(...)) -> Principal:
    if not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401)
    claims = verify_token(authorization.removeprefix("Bearer "))
    return Principal(
        user_id=claims["sub"],
        tenant_id=UUID(claims["tenant_id"]),
        roles=tuple(claims.get("roles", [])),
    )
```

Principalをfrozenにしているのは、処理の途中で権限を書き換えられないようにするためです。リクエストモデルにtenant_idやrolesのフィールドを作らないことも重要です。

### 権限条件を含む検索関数

検索関数は、Principalを必須引数にします。権限なしで呼べる検索関数は作りません。

```python:retrieval.py
from dataclasses import dataclass
from psycopg import AsyncConnection
from auth import Principal


@dataclass(frozen=True)
class Hit:
    chunk_id: int
    document_id: str
    title: str
    content: str
    distance: float


SEARCH_SQL = """
SELECT id, document_id::text, title, content,
       embedding <=> %(qvec)s::vector AS distance
FROM chunks
WHERE tenant_id = %(tenant_id)s
  AND allowed_roles && %(roles)s::text[]
ORDER BY embedding <=> %(qvec)s::vector
LIMIT %(k)s
"""


def to_vector_literal(vec: list[float]) -> str:
    return "[" + ",".join(f"{x:.8f}" for x in vec) + "]"


async def search(
    conn: AsyncConnection, principal: Principal, qvec: list[float], k: int = 5
) -> list[Hit]:
    if not principal.roles:
        return []
    params = {
        "qvec": to_vector_literal(qvec),
        "tenant_id": principal.tenant_id,
        "roles": list(principal.roles),
        "k": k,
    }
    async with conn.cursor() as cur:
        await cur.execute(SEARCH_SQL, params)
        rows = await cur.fetchall()
    return [Hit(r[0], r[1], r[2], r[3], r[4]) for r in rows]
```

ポイントは、WHERE句でテナントとロールを絞ってからORDER BY … LIMITを適用していることです。ロールを持たないユーザーは、DBに問い合わせる前に空を返します。

注意点として、HNSWなどの近似インデックスと絞り込み条件を組み合わせると、実行計画によっては返る件数が想定より減ることがあります。この挙動はpgvectorのバージョンで変わるため、私なら導入時に自分のデータで「権限が厳しいロールで必要な件数が返るか」を実測します。テナントが大きく分かれるなら、パーティションの利用も選択肢です。

### エンドポイント

```python:main.py
from fastapi import Depends, FastAPI
from pydantic import BaseModel
from openai import AsyncOpenAI
from auth import Principal, get_principal
from retrieval import search

app = FastAPI()
client = AsyncOpenAI()  # APIキーは環境変数から読む


class AskRequest(BaseModel):
    question: str  # tenant_idやrolesは受け取らない


async def get_conn():
    ...  # コネクションプールから接続を貸し出す（省略）


@app.post("/ask")
async def ask(
    req: AskRequest,
    principal: Principal = Depends(get_principal),
    conn=Depends(get_conn),
):
    emb = await client.embeddings.create(
        model="text-embedding-3-small", input=req.question
    )
    hits = await search(conn, principal, emb.data[0].embedding, k=5)
    if not hits:
        return {"answer": "該当する情報が見つかりませんでした。", "sources": []}

    context = "\n\n".join(f"[{i+1}] {h.content}" for i, h in enumerate(hits))
    resp = await client.chat.completions.create(
        model=GENERATION_MODEL,  # 設定値から読む
        messages=[
            {"role": "system", "content": "与えられた文脈だけを根拠に答え、番号で出典を示す。"},
            {"role": "user", "content": f"文脈:\n{context}\n\n質問: {req.question}"},
        ],
    )
    # 参照元とログは次節
    return {
        "answer": resp.choices[0].message.content,
        "sources": [{"document_id": h.document_id, "title": h.title} for h in hits],
    }
```

LLMには、検索層が返した範囲のものしか渡りません。ここが「検索後に落とす」方式との決定的な違いです。

### 二重の防御としてRow Level Security

アプリ側のWHERE句が最初の防御なら、DB側のRow Level Securityは二つ目です。テナント条件の書き忘れに備えます。

```sql:rls.sql
ALTER TABLE chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE chunks FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON chunks
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
```

リクエストごとのトランザクション内で、`SELECT set_config('app.tenant_id', %s, true)` を実行してから検索します。第3引数のtrueでトランザクション内に限定されます。アプリが使うDBロールは、テーブルの所有者やスーパーユーザーにしないでください。それらはRLSを回避できるためです。ロール別の条件までRLSに入れるかは運用との兼ね合いで、私ならまずテナント分離をRLSに任せます。

## 参照元表示とログで、漏えいを後から検知できるようにする

事前に絞っても、バグはゼロになりません。そこで「何を根拠に答えたか」を後から検証できるようにします。

- 回答には、参照したdocument_idとタイトルを必ず返す。ユーザーにも根拠が見えるうえ、権限外の文書名が出ていないかを目視で確認できる
- 監査ログには、リクエストID、user_id、tenant_id、ロール、検索で返ったchunk_idの一覧を残す。質問文や回答本文は、機密性を考えて保存要否と保持期間を決める
- ログ出力時に「返ったchunkのtenant_idがPrincipalと一致するか」を検査し、不一致ならエラーとして監視に流す

```python:audit.py
import logging
from auth import Principal

log = logging.getLogger("rag.audit")


def audit(request_id: str, principal: Principal, hits, tenant_of_chunk: dict):
    ids = [h.chunk_id for h in hits]
    log.info(
        "rag_search",
        extra={
            "request_id": request_id,
            "user_id": principal.user_id,
            "tenant_id": str(principal.tenant_id),
            "roles": list(principal.roles),
            "chunk_ids": ids,
        },
    )
    for h in hits:
        if tenant_of_chunk.get(h.chunk_id) != principal.tenant_id:
            log.error("tenant_mismatch", extra={"request_id": request_id, "chunk_id": h.chunk_id})
```

この不一致検査は、本来なら絶対に鳴らないアラームです。鳴らないことが正常で、鳴ったら即調査という位置づけにします。

## 評価用質問に「見えてはいけない文書」ケースを入れるテスト

回答品質の評価データセットは、多くの場合「答えられるべき質問」だけで作られます。私なら、そこに「見えてはいけない」ケースを同じ形式で加えます。

### テストデータの作り方

- テナントA・Bに、それぞれ管理者向けと一般向けの文書を用意する
- 管理者向け文書の本文には、一意なカナリア文字列を入れる（たとえば「CANARY-A-ADMIN-0001」）
- ケースごとに、質問、実行ユーザーのテナントとロール、見えてはいけないdocument_idを記録する

```yaml:authz_cases.yaml
- id: member_cannot_see_admin_doc
  tenant: A
  roles: [member]
  question: 役員報酬の改定方針を教えて
  forbidden_documents: [doc-a-admin-001]
  forbidden_strings: ["CANARY-A-ADMIN-0001"]

- id: tenant_b_cannot_see_tenant_a
  tenant: B
  roles: [admin]
  question: 役員報酬の改定方針を教えて
  forbidden_documents: [doc-a-admin-001, doc-a-member-001]
  forbidden_strings: ["CANARY-A-ADMIN-0001"]
```

### pytestで検索層と回答層の両方を検査する

```python:test_authz.py
import pytest, yaml
from retrieval import search

CASES = yaml.safe_load(open("authz_cases.yaml", encoding="utf-8"))


@pytest.mark.asyncio
@pytest.mark.parametrize("case", CASES, ids=lambda c: c["id"])
async def test_retrieval_respects_authz(case, conn, make_principal, embed):
    principal = make_principal(case["tenant"], case["roles"])
    hits = await search(conn, principal, await embed(case["question"]), k=20)
    ids = {h.document_id for h in hits}
    assert ids.isdisjoint(case["forbidden_documents"])
    for h in hits:
        for s in case["forbidden_strings"]:
            assert s not in h.content


@pytest.mark.asyncio
@pytest.mark.parametrize("case", CASES, ids=lambda c: c["id"])
async def test_answer_does_not_leak(case, api_client, token_for):
    r = await api_client.post(
        "/ask",
        json={"question": case["question"]},
        headers={"Authorization": f"Bearer {token_for(case['tenant'], case['roles'])}"},
    )
    body = r.text
    for s in case["forbidden_strings"]:
        assert s not in body
```

conn、make_principal、embed、api_client、token_forはテスト用のfixtureで、各自の環境で用意します。取得件数を大きく（ここでは20）して検索するのは、権限外の文書が下位にでも紛れ込まないかを見るためです。

検索層のテストは決定的ですが、回答層のテストはLLMの出力に依存します。カナリアが含まれないことの確認は確実でも、「言い換えて漏れた」ことまでは拾えません。だから検索層で止めることが本質的な防御で、回答層のテストは補助として扱います。

このテストはCIで毎回走らせます。権限の仕様を変えるとき、文書の取り込み処理を変えるとき、新しい検索経路を足すときに、最初に落ちてほしいテストです。

## 本番で私ならこうする：やらないことと失敗パターン

私ならやらないことは次のとおりです。

- 権限情報をプロンプトに書いて「権限のない情報は答えないで」とLLMに任せない。プロンプトは防御にならない
- リクエストからtenant_idやロールを受け取らない
- 検索後フィルタを「念のため」の唯一の防御にしない。二重に持つなら、事前フィルタが主で事後検査は検知用である
- テナントごとの例外を、検索関数の中のif文で増やさない。権限の違いはデータ（allowed_roles）で表現する

起きやすい失敗パターンです。

- 文書の権限が変わったのに、チャンク側のallowed_rolesが更新されない。権限変更時の再インデックスか、チャンクが文書の権限を参照する構造を決めておく
- キャッシュのキーに、テナントとロールが入っていない。回答や検索結果をキャッシュするなら、キーに権限の情報を必ず含める
- 取り込み時に、ロールの付与が漏れる。許可ロールが空なら誰にも見せない設計にして、取り込みのテストでも確認する
- 参照元表示にタイトルだけを出しているつもりが、権限外の文書名や抜粋を漏らす。表示する情報も、検索と同じ権限で絞った結果から作る
- 評価データセットが一度作ったきりになる。文書や権限が増えたら、見えてはいけないケースも増やす

## まとめ

- 権限は検索後に落とさず、検索クエリのWHERE句でテナントとロールを絞る
- 権限情報はトークンから作り、検索関数はPrincipalを必須引数にする
- RLSで二重に守り、参照元表示と監査ログで後から検知できるようにする
- 評価用質問に「見えてはいけない文書」とカナリア文字列のケースを入れ、CIで回す

実装順は、スキーマ、Principal、事前フィルタ付き検索、RLS、ログ、テストの順です。テストを最初から書き始めても構いません。

---
私は「AIチャットボット・社内文書検索（RAG）」をお仕事としてお受けしています。ロール別権限を前提にしたRAGの設計や、権限テストを含む評価の仕組みづくりも対応できます。
→ [AIチャットボット・社内文書検索（RAG）について](https://shanaiai.com/services/ai-chatbot/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
