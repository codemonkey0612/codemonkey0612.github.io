---
title: 共有APIキーをやめる第一歩：FastAPIでAIエージェントごとの短命トークンと監査ログを作る
tags:
  - FastAPI
  - Python
  - JWT
  - OAuth
  - 生成AI
private: false
updated_at: '2026-12-21T09:00:18+09:00'
id: 8f1d8c557c82f3d95e82
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
AIエージェントに1本のAPIキーを使い回させると、ログから「どのエージェントの操作か」が分からなくなります。キーを止めると全員が止まります。この記事では、エージェントごとの短命JWTを検証するFastAPIの最小実装を作ります。スコープ検査、エージェント単位の無効化、監査ログまでを扱います。

## 背景：WAGが解こうとしている問題

2026年12月に公開された Workload Authorization Grant（WAG）は、OAuthを土台にしたオープンスタンダードです。[Anthropicの公式解説](https://claude.com/resources/articles/workload-authorization-grant)によると、各エージェントが追跡できる身元と、範囲を絞ったアクセス権を持てます。資格情報はプラットフォームが発行する短命のものです。

同じ公式解説では、IETFのドラフトとして提案され、Claude Tagでは公開ベータ、Claude Managed Agentsでは非公開ベータとされています。そのため私は、本番の認可を今すぐ置き換える対象とは見ていません。一方で、解こうとしている問題は今の自前APIでも扱えます。

ここで作るのはWAGの実装ではありません。「エージェント単位の身元・短い期限・絞ったスコープ・追跡」という考え方を、JWTで最小限に再現したものです。

## 環境

- Python 3.12
- FastAPI、PyJWT、uvicorn（`pip install fastapi uvicorn pyjwt`）

## 実装：検証側のAPI

```python:main.py
import json
import logging
import os

import jwt
from fastapi import Depends, FastAPI, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

SECRET = os.environ["AGENT_TOKEN_SECRET"]
ISSUER = "agent-issuer"
AUDIENCE = "docs-api"

# 無効化したエージェントID。本番ではRedisやDBに置く
REVOKED_AGENTS: set[str] = set()

audit = logging.getLogger("audit")
logging.basicConfig(level=logging.INFO, format="%(message)s")

app = FastAPI()
bearer = HTTPBearer()


def require_scope(scope: str):
    def dependency(
        cred: HTTPAuthorizationCredentials = Depends(bearer),
    ) -> dict:
        try:
            claims = jwt.decode(
                cred.credentials,
                SECRET,
                algorithms=["HS256"],
                audience=AUDIENCE,
                issuer=ISSUER,
                options={"require": ["exp", "sub", "jti"]},
            )
        except jwt.PyJWTError:
            raise HTTPException(status_code=401, detail="invalid token")

        agent = claims["sub"]
        granted = claims.get("scope", "").split()
        allowed = agent not in REVOKED_AGENTS and scope in granted
        audit.info(json.dumps({
            "agent": agent,
            "jti": claims["jti"],
            "need": scope,
            "allowed": allowed,
        }))
        if agent in REVOKED_AGENTS:
            raise HTTPException(status_code=401, detail="revoked")
        if scope not in granted:
            raise HTTPException(status_code=403, detail="insufficient scope")
        return claims

    return dependency


@app.get("/docs/{doc_id}")
def read_doc(doc_id: str, claims: dict = Depends(require_scope("docs:read"))):
    return {"doc_id": doc_id, "agent": claims["sub"]}


@app.delete("/docs/{doc_id}")
def delete_doc(doc_id: str, claims: dict = Depends(require_scope("docs:delete"))):
    return {"deleted": doc_id}


@app.post("/admin/revoke/{agent_id}")
def revoke(agent_id: str):
    # 例示用。実運用では管理者認証を必ずかける
    REVOKED_AGENTS.add(agent_id)
    return {"revoked": agent_id}
```

ポイントは三つです。

- `options={"require": [...]}` で、exp・sub・jtiのいずれかが欠けたトークンを拒否する。期限切れの検証は、expがあれば既定で行われる。
- `algorithms` を明示し、受け付ける署名方式を固定する。
- 許可と拒否の両方を、エージェントIDつきでログに出す。

## 実装：発行側のスクリプト

```python:issue.py
import os
import sys
import time
import uuid

import jwt

agent_id, scope = sys.argv[1], sys.argv[2]
now = int(time.time())
claims = {
    "iss": "agent-issuer",
    "aud": "docs-api",
    "sub": agent_id,
    "scope": scope,
    "iat": now,
    "exp": now + 300,  # 5分で失効
    "jti": str(uuid.uuid4()),
}
print(jwt.encode(claims, os.environ["AGENT_TOKEN_SECRET"], algorithm="HS256"))
```

有効期限は5分にしました。長さは業務次第ですが、私なら最初は短く始め、更新の手間が問題になってから延ばします。

## 動作確認

```bash
export AGENT_TOKEN_SECRET=dev-only-secret-change-me
uvicorn main:app &

T=$(python issue.py support-bot "docs:read")
curl -s -H "Authorization: Bearer $T" localhost:8000/docs/a1
curl -s -o /dev/null -w "%{http_code}\n" -X DELETE \
  -H "Authorization: Bearer $T" localhost:8000/docs/a1
curl -s -X POST localhost:8000/admin/revoke/support-bot
curl -s -o /dev/null -w "%{http_code}\n" \
  -H "Authorization: Bearer $T" localhost:8000/docs/a1
```

期待する結果は次のとおりです。

- 1回目の読み取りは成功し、レスポンスに `support-bot` が入る。
- 削除は403になる。スコープが `docs:read` だけだからである。
- 無効化の後は、同じトークンでも401になる。他のエージェントのトークンは影響を受けない。
- 標準出力のログに、エージェントごとの許可と拒否が残る。

## 落とし穴

- HS256は検証側にも署名鍵を渡すことになる。本番では非対称鍵（RS256など）にし、検証側には公開鍵だけを置くのが安全である。
- 無効化リストをメモリに持つと、複数プロセスで食い違う。共有ストアに置くべきである。
- 監査ログにトークン本体を出してはいけない。上の例ではIDと `jti` だけにしている。
- `/admin/revoke` は例示である。実際には管理者の認証と認可が必須である。
- 人間ユーザーの権限をAIに丸ごと貸すと、追跡が元に戻る。AI用のスコープは人間用と分けるべきである。

## 私が本番でやること

認証・権限を統一した案件（OAuth 2.0、トークン管理、ロールベースアクセス制御、操作ログを整備）の経験から、認可の判定を一か所にまとめる利点は実感しています。上の `require_scope` はその考え方です。私なら、エンドポイントごとに判定を書かず、この依存関係に集約します。

また、ログは後付けにしません。最初から「誰が・何を・許可されたか」を残す設計にします。

## まとめ

エージェントごとの身元、短い期限、絞ったスコープ、ログ、個別の無効化は、WAGを待たなくても自前APIで作れます。標準に対応する日が来ても、この設計が整理されていれば移行の差分は小さくなります。まずは共有キーで動いているエージェントの棚卸しから始めてください。
