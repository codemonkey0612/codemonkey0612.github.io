---
title: OpenAI SDKのリトライ重複で料金が掛け算になる問題を、呼び出し予算で止める
tags:
  - Python
  - FastAPI
  - OpenAI
  - LLM
private: false
updated_at: '2026-12-20T09:00:17+09:00'
id: fb03a1bb528ec8771d3d
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
LLM APIの料金が跳ねる原因として、私が最初に疑うのはリトライの重複です。この記事では、リトライを1か所に集約し、1つの論理リクエストが使える呼び出し回数とトークン数に予算を付ける実装を示します。FastAPIで動く最小コードと、動作確認のテストまでをまとめます。

## 何が起きるのか

OpenAI公式のPython SDKは、[openai-pythonのREADME](https://github.com/openai/openai-python/blob/main/README.md)によると、タイムアウトしたリクエストを既定で2回リトライします。同じREADMEに、`max_retries`を0にすると無効化できるとも書かれています。

つまりSDKを何も設定せずに使うと、アプリ側のリトライやジョブキューの再実行と重なります。たとえば各層が最大3回試行する構成なら、最悪で3×3×3=27回の呼び出しになります。障害時ほど増えるので、落ち着いて原因を見る前に請求が膨らみます。

私はマルチテナントSaaSで、次の2点を最初に入れる方針にしています。これは設計方針であり、特定の案件の実績の話ではありません。

- リトライは自前のラッパ1か所だけにする
- 論理リクエストごとに呼び出し回数とトークンの予算を持つ

## 環境

- Python 3.11以上
- openai（v1系の`AsyncOpenAI`）
- FastAPI
- テストにpytestとpytest-asyncio

## 手順1：SDKのリトライを切り、予算付きラッパを作る

`contextvars`で予算を持たせると、深い呼び出し階層でも引数を引き回さずに済みます。エージェントが内部で何度LLMを呼んでも、同じ予算を共有できます。

```python:llm_client.py
import asyncio
import contextvars
import random
from dataclasses import dataclass

from openai import (
    APIConnectionError,
    APITimeoutError,
    AsyncOpenAI,
    InternalServerError,
    RateLimitError,
)

# SDK側の自動リトライは切る。再試行はこのファイルだけで制御する
client = AsyncOpenAI(max_retries=0, timeout=30.0)

RETRYABLE = (APIConnectionError, APITimeoutError, RateLimitError, InternalServerError)
MAX_ATTEMPTS = 3


class BudgetExceeded(Exception):
    def __init__(self, kind: str):
        super().__init__(kind)
        self.kind = kind


@dataclass
class CallBudget:
    max_calls: int
    max_tokens: int
    calls: int = 0
    tokens: int = 0

    def before_call(self) -> None:
        if self.calls >= self.max_calls:
            raise BudgetExceeded("calls")
        if self.tokens >= self.max_tokens:
            raise BudgetExceeded("tokens")
        self.calls += 1  # 失敗した試行も1回として数える

    def after_call(self, used: int) -> None:
        self.tokens += used


current_budget: contextvars.ContextVar[CallBudget] = contextvars.ContextVar("current_budget")


async def _create(**kwargs):
    return await client.chat.completions.create(**kwargs)


async def chat(model: str, messages: list[dict], max_output_tokens: int):
    budget = current_budget.get()
    last_exc: Exception | None = None
    for attempt in range(MAX_ATTEMPTS):
        budget.before_call()
        try:
            res = await _create(
                model=model,
                messages=messages,
                max_completion_tokens=max_output_tokens,
            )
        except RETRYABLE as e:
            last_exc = e
            await asyncio.sleep(min(8.0, 0.5 * 2**attempt) * random.uniform(0.5, 1.0))
            continue
        budget.after_call(res.usage.total_tokens if res.usage else 0)
        return res
    raise last_exc
```

ポイントは次のとおりです。

- `max_retries=0`でSDKの再試行を止め、再試行の回数と間隔を`chat`に集約している
- `before_call`は試行ごとに呼ぶので、リトライも予算を消費する
- 待ち時間は指数バックオフにジッターを足している
- 出力上限は必ず明示する。モデルによって引数名が異なる場合があるので、使うモデルのドキュメントで確認してください

## 手順2：エンドポイントで予算を張る

予算は「1リクエスト＝1予算」にします。テナント別の月次上限は別レイヤで持ち、ここでは暴走を1リクエスト内で止める役目だけを担わせます。

```python:main.py
from fastapi import FastAPI, HTTPException

from llm_client import BudgetExceeded, CallBudget, chat, current_budget

app = FastAPI()


@app.post("/v1/ask")
async def ask(body: dict):
    token = current_budget.set(CallBudget(max_calls=6, max_tokens=20_000))
    try:
        res = await chat(
            "your-model-name",
            [{"role": "user", "content": body["q"]}],
            max_output_tokens=800,
        )
    except BudgetExceeded as e:
        raise HTTPException(429, f"request budget exceeded: {e.kind}")
    finally:
        current_budget.reset(token)
    return {"answer": res.choices[0].message.content}
```

エージェントの場合も、ループの中で`chat`を呼ぶだけです。ステップ数が膨らんでも、`max_calls`で必ず止まります。

## 動作確認：失敗を注入して回数を数える

ネットワーク障害を模した例外を投げ続け、呼び出しが予算どおりに止まるかをテストします。

```python:test_budget.py
import httpx
import pytest
from openai import APIConnectionError

import llm_client
from llm_client import BudgetExceeded, CallBudget, current_budget


@pytest.mark.asyncio
async def test_retries_stop_at_budget(monkeypatch):
    calls = 0

    async def always_fail(**kwargs):
        nonlocal calls
        calls += 1
        raise APIConnectionError(request=httpx.Request("POST", "http://example.invalid"))

    monkeypatch.setattr(llm_client, "_create", always_fail)
    monkeypatch.setattr(llm_client.asyncio, "sleep", lambda s: _noop())
    current_budget.set(CallBudget(max_calls=2, max_tokens=1000))

    with pytest.raises(BudgetExceeded):
        await llm_client.chat("m", [{"role": "user", "content": "x"}], 10)
    assert calls == 2


async def _noop():
    return None
```

`MAX_ATTEMPTS`が3でも`max_calls`が2なので、実際の呼び出しは2回で止まります。27回のような掛け算が起きないことを、数字で確認できます。

## 落とし穴

- 失敗した試行のトークン消費は、レスポンスが取れないと分からない。回数で上限を掛けておくのはそのためだ
- Celeryなどのジョブキュー側にも再実行の設定がある。ここを放置すると、予算は再実行のたびに作り直される。私ならジョブ全体の予算を先に決め、キューの再実行回数を明示的に絞る
- `contextvars`は`asyncio.create_task`にコピーが渡る。ただしオブジェクトは共有されるので、並列タスクが同じ予算を消費する。意図した動きだが、並列数が多いと`max_calls`の見積もりが変わる
- 429のうち、利用枠の枯渇とレート制限は意味が異なる場合がある。枯渇を示すエラーまで再試行しても無駄なので、プロバイダのエラー仕様を確認して分ける必要がある

## 本番での判断

私なら、テナント別の上限より先にこの層を入れます。理由は、実装が数十行で済み、障害時の被害を最も直接的に抑えられるからです。値は最初は緩く置き、ログで1リクエストあたりの実測呼び出し回数を見てから締めます。

## まとめ

- SDKの既定リトライとアプリ側の再試行は、重なると掛け算になる
- `max_retries=0`で再試行を1か所に集約する
- `contextvars`の予算で、呼び出し回数とトークンを1リクエスト単位で止める
- 失敗を注入するテストで、上限の効きを数字で確かめる
