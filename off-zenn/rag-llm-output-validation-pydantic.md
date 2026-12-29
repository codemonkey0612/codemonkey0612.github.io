---
title: LLMが返したJSONを信用しない：RAG回答の出力検証をPydanticで実装する
emoji: 🧪
type: tech
topics:
  - rag
  - llm
  - python
  - pydantic
  - fastapi
published: true
published_at: 2027-01-05 09:00
---

LLMが返したJSONは、スキーマに沿っていても「正しい」とは限りません。この記事では、RAGの回答・参照元ID・拒否フラグをPydanticで検証し、失敗したら1回だけ再試行し、それでもだめなら「分からない」に倒す実装を示します。コードはPydantic v2系とFastAPIを前提にしています。RAGを本番に出す前に、参照元表示と回答抑制の土台を固めたいエンジニア向けです。

## なぜ構造化出力でも検証が要るのか：実運用で起きる壊れ方

構造化出力の機能を使えば、JSONとして構文的に壊れる確率は下がります。しかし「形が合う」ことと「中身が正しい」ことは別問題です。私が警戒している壊れ方は次のとおりです。

- 検索結果に存在しない参照元IDを返す（もっともらしいIDの捏造）
- `refused: true` なのに、回答本文で断定的に答えている
- `refused: false` なのに、参照元が空である
- 回答が空文字、または極端に長い
- 参照元IDが重複している
- モデルやAPIの都合で、JSONが途中で切れる

とくに2つ目から4つ目は、スキーマの型だけでは検出できません。参照元を画面に表示するRAGでは、実在しないIDがそのまま「根拠」として表示されると、信頼を一気に失います。

私が関わった文書解析システムの案件では、参照元を表示し、情報が足りないときは回答を控える仕組みにしました。マルチテナントSaaSの案件でも参照元を表示しました。この方針は「LLMの出力は検証してから使う」という前提がないと成立しません。以下の実装は、その考え方を一般化したものです。

## 回答スキーマを決める：answer・citations・refusedの3項目

項目は最小にします。多いほど、検証すべき組み合わせも増えるからです。

- `answer`：ユーザーに見せる回答本文
- `citations`：根拠にした検索チャンクのID一覧
- `refused`：根拠が不足していて答えられないときの `true`

「分からない」を文章ではなく真偽値で返させるのがポイントです。文章の「分かりません」を後から判定するのは不安定ですが、フラグなら機械的に分岐できます。

チャンクIDは、DBの主キーそのままではなく、プロンプト内で `c1`、`c2` のような短い連番にして渡すと、転記ミスが減ります。私ならそうします。検索のたびに連番から実IDへ対応表を作り、検証後に実IDへ戻します。

## Pydanticで検証する：参照元IDが検索結果に実在するか

検索結果のID集合は、リクエストごとに変わります。Pydantic v2では `model_validate_json` の `context` で渡し、バリデータ内の `ValidationInfo` から読めます。

```python:schema.py
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationInfo,
    field_validator,
    model_validator,
)


class RagAnswer(BaseModel):
    model_config = ConfigDict(extra="forbid")

    answer: str = Field(max_length=2000)
    citations: list[str] = Field(default_factory=list, max_length=5)
    refused: bool

    @field_validator("citations")
    @classmethod
    def citations_must_exist(
        cls, v: list[str], info: ValidationInfo
    ) -> list[str]:
        ctx = info.context or {}
        allowed: set[str] = ctx.get("allowed_ids", set())
        unknown = [c for c in v if c not in allowed]
        if unknown:
            raise ValueError(f"unknown citation ids: {unknown}")
        return list(dict.fromkeys(v))  # 重複を順序を保って除去

    @model_validator(mode="after")
    def check_consistency(self) -> "RagAnswer":
        if self.refused:
            if self.citations:
                raise ValueError("refused=true but citations present")
        else:
            if not self.answer.strip():
                raise ValueError("empty answer")
            if not self.citations:
                raise ValueError("answer without citations")
        return self
```

ポイントを説明します。

- `extra="forbid"`：想定外のキーを拒否する。プロンプト注入で余計なフィールドが混ざる事態にも気づける
- `citations_must_exist`：`context` の `allowed_ids` と突き合わせる。コンテキストが無いときは空集合になり、必ず失敗する（安全側に倒す）
- `check_consistency`：拒否フラグ、回答本文、参照元の3項目の整合を見る
- 重複IDは弾かず、正規化して通す。直せるものは直し、直せないものだけ失敗にするのが運用しやすい

なお「参照元が実在する」ことは「その参照元が回答を本当に支持する」ことを意味しません。後者はこのバリデータでは検証できません。評価用データでの人手確認や別の判定が必要で、後述します。

## 失敗時の方針：再試行は1回、それでもだめなら「分からない」

失敗したときの選択肢は、再試行か、諦めて拒否に倒すかの二択です。私なら次の方針にします。

- 再試行は1回だけ。何度も回すとレイテンシとコストが膨らむ
- 再試行時は、検証エラーの内容（どのフィールドがなぜ不正か）をモデルに伝える
- 2回失敗したら、固定文言の「分からない」を返す
- 検証失敗を、成功したように見せかけない（ログと戻り値のフラグで区別する）

再試行で伝えるエラーは、入力値をそのまま含めず、場所と種類だけにします。

```python:generate.py
import logging
from dataclasses import dataclass
from typing import Awaitable, Callable

from pydantic import ValidationError

from schema import RagAnswer

log = logging.getLogger("rag.validation")

FALLBACK_TEXT = "ご質問に答えるための十分な根拠が見つかりませんでした。"


@dataclass
class Chunk:
    id: str
    text: str


@dataclass
class Result:
    answer: RagAnswer
    attempts: int
    degraded: bool  # 検証失敗で拒否に倒した場合 True


# call_llm(question, chunks, feedback) -> JSON文字列
LlmCall = Callable[[str, list[Chunk], str | None], Awaitable[str]]


async def generate_validated(
    question: str,
    chunks: list[Chunk],
    call_llm: LlmCall,
    max_attempts: int = 2,
) -> Result:
    ctx = {"allowed_ids": {c.id for c in chunks}}
    feedback: str | None = None

    for attempt in range(1, max_attempts + 1):
        raw = await call_llm(question, chunks, feedback)
        try:
            parsed = RagAnswer.model_validate_json(raw, context=ctx)
            return Result(parsed, attempt, degraded=False)
        except ValidationError as e:
            problems = [
                (".".join(map(str, err["loc"])), err["type"])
                for err in e.errors()
            ]
            log.warning(
                "validation_failed attempt=%d problems=%s raw_len=%d",
                attempt, problems, len(raw),
            )
            feedback = f"前回の出力は検証に失敗しました: {problems}"

    fallback = RagAnswer(answer=FALLBACK_TEXT, citations=[], refused=True)
    return Result(fallback, max_attempts, degraded=True)
```

`call_llm` は注入にしています。OpenAI APIなど実際の呼び出しを差し替えられ、テストでは偽の文字列を返す関数で全パターンを検証できます。

ログには入力値（`err["input"]`）を入れていません。回答や社内文書の断片が混ざる可能性があるためです。生の出力を残す場合は、保存先のアクセス権と保持期間を別に設計してください。

## FastAPIに組み込み、失敗をログに残す

エンドポイントでは、`degraded` をレスポンスに含めます。フロントが「検証失敗による拒否」と「根拠不足による通常の拒否」を区別できるようにするためです。

```python:main.py
from fastapi import FastAPI
from pydantic import BaseModel

from generate import Chunk, generate_validated

app = FastAPI()


class AskRequest(BaseModel):
    question: str


class AskResponse(BaseModel):
    answer: str
    citations: list[str]
    refused: bool
    degraded: bool


async def retrieve(question: str) -> list[Chunk]:
    ...  # ベクトル検索。テナント・権限で絞り込んだ結果を返す


async def call_llm(
    question: str, chunks: list[Chunk], feedback: str | None
) -> str:
    ...  # LLM APIを呼び、JSON文字列を返す


@app.post("/ask", response_model=AskResponse)
async def ask(req: AskRequest) -> AskResponse:
    chunks = await retrieve(req.question)
    if not chunks:
        return AskResponse(
            answer="該当する文書が見つかりませんでした。",
            citations=[], refused=True, degraded=False,
        )
    result = await generate_validated(req.question, chunks, call_llm)
    a = result.answer
    return AskResponse(
        answer=a.answer, citations=a.citations,
        refused=a.refused, degraded=result.degraded,
    )
```

検索結果が0件のときは、LLMを呼ばずに拒否します。コストも誤回答も減らせます。

マルチテナントでは、`retrieve` の段階でテナントと権限で絞ることが前提です。検証の `allowed_ids` が「そのユーザーが見てよいチャンク」だけになるので、他テナントのIDが紛れ込んでも弾けます。ただし本来は検索側で防ぐべきことで、検証は二重の安全網という位置づけです。

## 評価用質問で検証失敗率を監視する：私なら本番でこうする

ログに残した失敗は、数えて初めて役に立ちます。私なら次の指標を見ます。

- 1回目の検証失敗率（プロンプトやモデル変更の影響が出やすい）
- 2回目も失敗した率（`degraded` の率。ユーザー体験に直結する）
- 失敗の種類別の件数（未知ID、空の参照元、拒否の矛盾など）
- 拒否率（高すぎれば検索不足、低すぎれば回答抑制が効いていない恐れ）

私が関わった案件では、評価用の質問データで検索精度と回答品質を検証していました。同じ考え方で、プロンプト、モデル、チャンク分割を変えるたびに、評価用質問を流して上の指標を比較します。「答えられない質問」も評価セットに入れておくと、拒否が正しく働くかを確認できます。

しきい値は一般論では決められません。まず現状値を取り、前回より悪化したらリリースを止める、という運用が現実的です。

### 落とし穴

- 検証を通ったことを「正しい回答」と誤解する。実在IDでも、内容が支持されていない場合がある
- 再試行を増やして失敗率を隠す。1回目の失敗率は別に記録する
- `degraded` を握りつぶす。フロントで区別しないと、原因調査ができない
- ログに回答や文書の本文を丸ごと残す。機密情報の保管場所が増える
- ストリーミング表示と併用する。検証は完了後にしかできないため、検証前の文を見せる設計は避ける

## まとめ

- 構造化出力でも、参照元IDの実在と項目間の整合は自分で検証する
- スキーマは `answer`、`citations`、`refused` の3項目に絞る
- 検索結果のIDは `context` で渡し、Pydanticのバリデータで突き合わせる
- 失敗時は、エラー内容を添えて1回だけ再試行し、だめなら固定文言で拒否する
- 失敗の種類と率を記録し、評価用質問で変更のたびに比較する

LLMを「信用しない」のは、使わないためではなく、安心して使うためです。

---

私は「AIチャットボット・社内文書検索（RAG）」をお仕事としてお受けしています。回答の参照元表示や、根拠が足りないときに回答を控える仕組みは、この記事のような出力検証があって初めて本番で安定します。
→ [AIチャットボット・社内文書検索（RAG）について](https://shanaiai.com/services/ai-chatbot/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
