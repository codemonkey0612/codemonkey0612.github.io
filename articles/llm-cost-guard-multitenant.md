---
title: LLM APIの料金を青天井にしない：マルチテナントSaaSで私が入れるテナント別の上限と計測
emoji: 💸
type: tech
topics:
  - llm
  - fastapi
  - postgres
  - ai
  - python
published: true
published_at: 2026-12-20 09:00
---

LLM APIの料金を抑える有効な方法の一つは、テナント単位で「呼ぶ前に予約し、呼んだ後に精算する」仕組みを入れることです。この記事では、FastAPIとPostgreSQLでその最小構成を示します。あわせて、リトライや暴走で料金が跳ねる失敗モードと、私が本番で最初に入れるガードの優先順位も書きます。マルチテナントのAI SaaSを運用している、またはこれから作るバックエンドエンジニア向けです。

私は中堅IT企業向けのAIエージェント・マルチテナントSaaS開発（2024-04〜2026-07、AIエンジニア・テックリード）に携わりました。課題の一つは、回答品質・速度・運用コストの両立でした。以下の実装案はその文脈を踏まえた私の設計方針であり、特定の案件で実際にこの構成を運用した、という話ではありません。

## なぜ「全体の月額上限」だけでは足りないのか

LLMプロバイダ側で組織全体の月額上限を設定するのは必須です。ただしそれだけでは、マルチテナントSaaSでは次の問題が残ります。

- 1社の暴走で上限に達すると、全テナントのAI機能が止まる
- どのテナントがいくら使ったか分からず、料金プランとの突き合わせができない
- 上限到達が月末に起きると、影響が全員に及ぶ

つまり全体上限は「会社が破産しないための最後の砦」です。テナントごとの公平性や原価管理は別のレイヤで持つ必要があります。私なら、全体上限を最終防衛線、テナント別上限を日常の制御として二段構えにします。

## 失敗モード：リトライ・ループ・長文入力

料金が跳ねる原因は、多くの場合「悪意」ではなく実装上の増幅です。典型例を挙げます。

### リトライの多段化

SDKの自動リトライ、アプリ側のリトライ、ジョブキューの再実行が重なると、1回の操作が掛け算で増えます。たとえば各層が最大3回試行する（初回＋リトライ2回）なら、3層で最悪3×3×3=27回の呼び出しになります。

### エージェントのループ

ツール呼び出しを繰り返すエージェントが、終了条件を満たせず回り続けるパターンです。ステップ数の上限がなければ、1リクエストで延々とトークンを消費します。

### 長文入力とコンテキストの肥大

ユーザーが巨大な文書を貼る、会話履歴を全件送る、RAGで取得チャンクを増やしすぎる。いずれも入力トークンが静かに膨らみます。入力長の上限は、課金の前にまず品質の面でも必要です。

### 夜間バッチの暴走

インデックス化や一括要約のバッチが、テナントの設定ミスで想定の数十倍のデータを処理することもあります。人が見ていない時間帯なので気付きが遅れます。

対策の方針は共通です。1つの論理リクエストに対して、トークンと回数の予算を先に確保し、超えたら止めます。

## 利用量テーブルの設計

記録は「テナント・機能・モデル」の3軸で持ちます。機能別に見られないと、どの機能が原価を押し上げているか分かりません。モデル別に見られないと、安いモデルへ切り替える判断ができません。

```sql:schema.sql
CREATE TABLE tenant_limits (
  tenant_id       uuid PRIMARY KEY,
  daily_tokens    bigint NOT NULL,
  monthly_tokens  bigint NOT NULL,
  on_exceed       text   NOT NULL DEFAULT 'block'
                  CHECK (on_exceed IN ('block', 'degrade'))
);

-- 上限判定用の集計カウンタ（高頻度更新はこちらに寄せる）
CREATE TABLE usage_counters (
  tenant_id    uuid   NOT NULL,
  period_type  text   NOT NULL CHECK (period_type IN ('day', 'month')),
  period_start date   NOT NULL,
  used_tokens  bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, period_type, period_start)
);

-- 明細（分析・請求突き合わせ用）
CREATE TABLE llm_usage (
  id             bigserial PRIMARY KEY,
  request_id     text   NOT NULL UNIQUE,
  tenant_id      uuid   NOT NULL,
  feature        text   NOT NULL,
  model          text   NOT NULL,
  input_tokens   integer NOT NULL,
  output_tokens  integer NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON llm_usage (tenant_id, created_at);
```

設計の要点は三つです。

- 判定は`usage_counters`で行い、明細の`SUM`は使わない。リクエストのたびに集計すると遅く、並行実行で判定もずれる
- `request_id`にUNIQUE制約を付け、再実行時の二重記録を防ぐ
- 金額は明細に固定せず、モデル別の単価表をアプリ設定かテーブルで持ち、集計時に掛ける。単価改定で過去データが壊れない

上限をトークン数で持つか金額で持つかは悩みどころです。私ならまずトークンで始めます。単価の変動に左右されず、実装も単純だからです。モデルごとの単価差が大きくなったら、金額換算の上限を追加します。

## FastAPIでの実装：予約してから呼び、実績で精算する

「呼ぶ前にチェック、呼んだ後に記録」だけだと、同時リクエストが多いときに上限を超えて通ってしまいます。そこで、見積もりトークンを先に原子的に加算（予約）し、呼び出し後に実績との差分を精算します。

```python:usage_guard.py
from datetime import date, datetime
from zoneinfo import ZoneInfo

import asyncpg
from fastapi import HTTPException

JST = ZoneInfo("Asia/Tokyo")


def periods(now: datetime | None = None) -> tuple[date, date]:
    d = (now or datetime.now(JST)).date()
    return d, d.replace(day=1)


class QuotaExceeded(Exception):
    def __init__(self, scope: str):
        self.scope = scope


async def _add(conn, tenant_id, ptype, pstart, delta, limit):
    await conn.execute(
        """INSERT INTO usage_counters (tenant_id, period_type, period_start)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING""",
        tenant_id, ptype, pstart,
    )
    row = await conn.fetchrow(
        """UPDATE usage_counters
              SET used_tokens = used_tokens + $4
            WHERE tenant_id = $1 AND period_type = $2 AND period_start = $3
              AND used_tokens + $4 <= $5
        RETURNING used_tokens""",
        tenant_id, ptype, pstart, delta, limit,
    )
    if row is None:
        raise QuotaExceeded(ptype)


async def reserve(pool: asyncpg.Pool, tenant_id, tokens: int) -> None:
    day, month = periods()
    async with pool.acquire() as conn:
        lim = await conn.fetchrow(
            "SELECT daily_tokens, monthly_tokens FROM tenant_limits "
            "WHERE tenant_id = $1", tenant_id)
        if lim is None:
            raise HTTPException(403, "tenant limit is not configured")
        async with conn.transaction():  # 片方でも超過なら両方ロールバック
            await _add(conn, tenant_id, "day", day, tokens, lim["daily_tokens"])
            await _add(conn, tenant_id, "month", month, tokens, lim["monthly_tokens"])


async def settle(pool, tenant_id, reserved, actual, *, request_id,
                 feature, model, input_tokens, output_tokens) -> None:
    day, month = periods()
    diff = actual - reserved  # 負なら返却
    async with pool.acquire() as conn, conn.transaction():
        for ptype, pstart in (("day", day), ("month", month)):
            await conn.execute(
                """UPDATE usage_counters SET used_tokens = used_tokens + $4
                    WHERE tenant_id=$1 AND period_type=$2 AND period_start=$3""",
                tenant_id, ptype, pstart, diff)
        await conn.execute(
            """INSERT INTO llm_usage (request_id, tenant_id, feature, model,
                                      input_tokens, output_tokens)
               VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (request_id) DO NOTHING""",
            request_id, tenant_id, feature, model, input_tokens, output_tokens)
```

ポイントを説明します。

- `_add`の`UPDATE ... WHERE used_tokens + $4 <= $5`が肝である。判定と加算が1文で原子的に行われるため、並行リクエストでも上限を超えない
- 日次と月次を同一トランザクションに入れ、片方が超過したら予約を取り消す
- 日付はJST基準で切っている。テナントごとにタイムゾーンが違う場合は、`tenant_limits`にタイムゾーン列を足す
- 精算の`diff`で、見積もりと実績のズレを吸収する

次に、エンドポイント側です。LLM呼び出しは`call_llm`という自前の関数に閉じ込め、入出力トークン数を返す想定にしています。

```python:main.py
import uuid
from fastapi import FastAPI, Depends, Request, HTTPException

from usage_guard import reserve, settle, QuotaExceeded

app = FastAPI()
MAX_INPUT_CHARS = 20_000
MAX_OUTPUT_TOKENS = 1_000


def estimate_tokens(text: str) -> int:
    # 概算。日本語は文字数に近い値で見積もる安全側の設計
    return len(text)


async def call_llm(prompt: str, model: str, max_output_tokens: int) -> dict:
    """プロバイダ呼び出しの薄いラッパ。
    戻り値: {"text": str, "input_tokens": int, "output_tokens": int}
    SDK側の自動リトライは最小にし、再試行はここだけで制御する。"""
    raise NotImplementedError


@app.post("/v1/summarize")
async def summarize(req: Request, body: dict, tenant_id=Depends(get_tenant_id)):
    text = body["text"]
    if len(text) > MAX_INPUT_CHARS:
        raise HTTPException(413, "input too long")

    request_id = req.headers.get("Idempotency-Key") or str(uuid.uuid4())
    reserved = estimate_tokens(text) + MAX_OUTPUT_TOKENS
    pool = req.app.state.pool

    try:
        await reserve(pool, tenant_id, reserved)
    except QuotaExceeded as e:
        raise HTTPException(
            429, f"{e.scope} quota exceeded",
            headers={"Retry-After": "3600"})

    try:
        res = await call_llm(text, "your-model-name", MAX_OUTPUT_TOKENS)
    except Exception:
        await settle(pool, tenant_id, reserved, 0, request_id=request_id,
                     feature="summarize", model="your-model-name",
                     input_tokens=0, output_tokens=0)
        raise

    actual = res["input_tokens"] + res["output_tokens"]
    await settle(pool, tenant_id, reserved, actual, request_id=request_id,
                 feature="summarize", model="your-model-name",
                 input_tokens=res["input_tokens"],
                 output_tokens=res["output_tokens"])
    return {"summary": res["text"]}
```

`get_tenant_id`は認証済みトークンからテナントIDを取る依存関数で、ここでは省略しています。テナントIDをリクエストボディから受け取る設計は避けるべきです。

実装上の注意点です。

- 失敗時は予約を全額返却しているが、プロバイダ側で課金が発生した失敗もあり得る。タイムアウトで応答を取り損ねた場合などである。この扱いは、利用しているプロバイダの課金仕様を確認して決める
- `max_output_tokens`は必ず明示する。出力側の暴走を上限で抑える最も簡単な手段である
- エージェントでは、ステップごとに`reserve`するか、1ジョブ全体の予算を先に取り、ステップ数の上限も併せて持たせる

## 上限超過時の挙動：止める・縮める・通知する

超過時の動作は3つの選択肢があり、機能の性質で分けるのが私の基本方針です。

### 止める（block）

429を返し、`Retry-After`を付けます。コストが読めない機能や、自由入力の生成機能に向きます。フロントエンドでは「本日の上限に達しました」と明確に表示し、サイレントに失敗させないことが大切です。

### 縮める（degrade）

出力上限を下げる、安価なモデルに切り替える、RAGの取得件数を減らす、といった手段です。社内検索のように「答えが少し粗くても止まるよりまし」な機能に向きます。`tenant_limits.on_exceed`で切り替えられるようにしておくと、契約プランに反映できます。ただし縮めた応答であることをレスポンスに明示してください。

### 通知する

上限の80%到達で、テナント管理者と運用側に一度だけ通知します。判定は`usage_counters`を定期ジョブで見るだけで足ります。通知済みフラグを持たないと、毎回送って無視されるようになります。

私の判断基準は次のとおりです。

- 止めても業務が止まらない機能は block
- 止めると業務が止まる機能は degrade と通知を先に出し、それでも超えたら block
- 管理者向けの警告は、超過してからではなく手前で出す

## 評価用データセットとコスト指標を一緒に回す

コスト対策で怖いのは、気付かないうちに品質が落ちることです。プロンプトを短くする、モデルを替える、取得件数を減らすといった変更は、必ず評価用データセットで品質を測ってから入れます。

私が見るのは、品質スコアとコスト指標を同じ表に並べることです。

- ケースあたりの平均入力・出力トークン
- 正解1件あたりのトークン数
- 最悪ケース（95パーセンタイルなど）のトークン数

評価実行も本番と同じ`llm_usage`に記録し、評価専用のテナントIDを用意します。評価用テナントにも上限を付けておけば、評価スクリプトの暴走で請求が膨らむ事故を防げます。回帰評価をCIに組み込む場合は、特にこの上限が効きます。

## 本番で私ならこう決める：最初に入れる3つのガード

全部を一度に作る必要はありません。私なら次の順で入れます。

1. リクエスト単位の上限。入力長の上限、`max_output_tokens`の明示、エージェントのステップ数上限、リトライ回数の一本化である。実装が軽く、効果は最も大きい。
2. テナント別の日次上限。月次より日次を先に入れる。暴走は数時間で起きるので、月次だと気付いた時点で手遅れである
3. 利用量の計測とアラート。機能・モデル別に記録し、80%到達を通知する。計測がなければ、上限値の妥当性も判断できない。

上限値の決め方は、最初は緩めに置くのが現実的です。数週間の実測から、テナントごとの通常利用の数倍を日次上限にし、運用しながら締めます。最初から厳しくすると、正当な利用が止まり信頼を損ねます。

## 落とし穴

- 見積もりが甘いと、予約が過大で正当な利用が弾かれたり、過小で超過したりする。精算で補正はされるが、1回分の超過は起こり得る
- カウンタ行は同じテナントで更新が競合する。極端に高頻度なら、Redisなどで前段に寄せる検討が必要になる
- 日次・月次の境界でカウンタ行が新規作成されるため、`ON CONFLICT DO NOTHING`を忘れると同時初回アクセスで失敗する
- 上限の設定漏れのテナントは、私なら通さない（拒否）側に倒す。デフォルト無制限は事故のもとである
- プロバイダ側の全体上限は外さない。アプリのバグは必ずある

## まとめ

テナント別の上限は、コスト対策であると同時に、他のテナントを巻き込まないための分離でもあります。呼ぶ前に予約して、呼んだ後に精算する形にすれば、並行リクエストでも上限を守れます。まずはリクエスト単位の上限、次に日次上限、最後に計測とアラートの順で入れてみてください。品質を落とさずにコストを締めるには、評価用データセットと同じ指標で測り続けることが欠かせません。

---

私は「生成AI・ChatGPT業務アプリ開発」をお仕事としてお受けしています。テナント別のトークン計測や上限制御は、マルチテナントのAI業務アプリを安心して運用するための設計として、ご相談いただける領域です。
→ [生成AI・ChatGPT業務アプリ開発について](https://shanaiai.com/services/ai-apps/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
