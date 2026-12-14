---
title: RAGの「引用の正しさ」をテストで守る：参照元IDが検索結果に実在するかをPythonで検証する
emoji: 🔎
type: tech
topics:
  - rag
  - python
  - llm
  - testing
  - fastapi
published: true
published_at: 2026-12-16 09:00
---

参照元つきRAGで一番まずいのは、回答に付いた参照元が検索で取得していない文書だった、という状態です。本記事では「LLMには検索結果のIDだけを引用させ、後段でIDの実在を機械的に検証する」実装を、Pythonのコードと失敗パターン付きで示します。検証に落ちた回答は再生成せず「控える」。私なら本番では、これを既定にします。RAGを本番に出す、あるいは出している途中のエンジニア向けの内容です。

## 参照元つきRAGで起きがちな「実在しない引用」という失敗

参照元の表示は、ユーザーが回答を確認できるようにするための機能です。だから参照元が嘘だと、無いより悪い結果になります。「根拠付きに見える誤答」は、ユーザーが疑わなくなるからです。

LLMに「参考にした文書名やURLも書いて」と頼むと、次のような失敗が起きえます。

- 存在しない文書IDや文書名を、それらしく生成する
- 検索結果にはあるIDを、桁や接頭辞を崩して書く（`S01` を `S1` と書くなど）
- 今回の検索では取得していない文書を、事前知識や会話履歴から引用する
- 本文中の引用番号と、末尾の参照元リストが食い違う
- 参照元は実在するが、その文書には回答の内容が書かれていない

最後の失敗はIDの照合では防げません。この限界は後半で扱います。まず前半の4つは、機械的に確実に潰せます。

私は過去の2案件で、RAGの回答に参照元を表示する仕組みと、評価用の質問データで品質を確認する仕組みを担当しました。1件目の文書解析システムでは、情報が足りないときに回答を控える仕組みも入れています。本記事の実装は、その経験を踏まえて書き下ろした一例です。個別案件のコードそのものではありません。

## 方針：LLMには検索結果のIDだけを引用させ、後段で検証する

方針は3つです。

1. 検索結果の各チャンクに、リクエスト単位で短いIDを振る（`S1`、`S2` など）
2. LLMにはURLや文書名を書かせず、IDだけを構造化出力で返させる
3. 返ってきたIDを、そのリクエストで実際に渡した検索結果の集合と照合する

ポイントは、IDを永続的なDBの主キーにしないことです。リクエスト単位の連番にすると、LLMが過去の会話や学習済みの知識からIDを再現しにくくなります。表示用のタイトルやURLは、検証済みのIDからサーバー側で引きます。LLMに書かせないので、URLが捏造される余地がなくなります。

## Pythonで実装する引用検証（構造化出力とID照合）

pydantic v2 を使います。まず出力のスキーマです。

```python:schema.py
from pydantic import BaseModel, Field


class Citation(BaseModel):
    chunk_id: str = Field(description="検索結果のID。例: S1")
    quote: str = Field(description="根拠となる原文の短い抜粋")


class RagAnswer(BaseModel):
    answer: str = Field(description="回答本文。根拠には [S1] の形式で番号を付ける")
    citations: list[Citation]
    insufficient: bool = Field(description="根拠が足りず回答できない場合はtrue")
```

`insufficient` を必須にしているのは、LLMに「答えない」という正規の逃げ道を与えるためです。逃げ道がないと、根拠が無くても無理に答えを作りやすくなります。

次に検証関数です。LLM呼び出しとは完全に切り離し、純粋関数にします。テストしやすくなるからです。

```python:verify.py
import re
import unicodedata
from dataclasses import dataclass, field

from schema import RagAnswer

MARKER = re.compile(r"\[(S\d+)\]")


@dataclass
class Verdict:
    ok: bool
    reasons: list[str] = field(default_factory=list)


def _norm(text: str) -> str:
    text = unicodedata.normalize("NFKC", text)
    return re.sub(r"\s+", "", text)


def verify_citations(ans: RagAnswer, retrieved: dict[str, str]) -> Verdict:
    """retrieved は {チャンクID: チャンク本文}。今回の検索結果だけを渡す。"""
    reasons: list[str] = []

    if ans.insufficient:
        if ans.citations:
            reasons.append("insufficient_with_citations")
        return Verdict(not reasons, reasons)

    if not ans.citations:
        reasons.append("no_citations")

    cited = {c.chunk_id for c in ans.citations}

    unknown = cited - retrieved.keys()
    if unknown:
        reasons.append(f"unknown_id:{sorted(unknown)}")

    marked = set(MARKER.findall(ans.answer))
    if marked != cited:
        reasons.append(f"marker_mismatch:{sorted(marked ^ cited)}")

    for c in ans.citations:
        body = retrieved.get(c.chunk_id)
        if body is not None and _norm(c.quote) not in _norm(body):
            reasons.append(f"quote_not_found:{c.chunk_id}")

    return Verdict(not reasons, reasons)
```

各チェックの意味は次のとおりです。

- `unknown_id`：検索結果に無いIDを引用している。捏造と、他リクエストのID混入を検出する
- `marker_mismatch`：本文の `[S1]` と引用リストが一致しない。差分は対称差で出す
- `quote_not_found`：抜粋が、そのチャンクの本文に含まれない。NFKC正規化と空白除去を挟み、全角半角や改行の揺れによる誤検出を防ぐ
- `no_citations`：答えているのに根拠がゼロ

抜粋の照合は、「IDは実在するが内容が無関係」という失敗を部分的に防ぎます。LLMに原文のまま抜粋させ、それが本当にそのチャンクにあるかを見る方式です。ただし抜粋が実在することは、回答がその抜粋から導けることまでは保証しません。この限界は後で述べます。

呼び出し側はこうなります。

```python:service.py
from verify import verify_citations

ABSTAIN = "確認できる根拠が見つからなかったため、回答を控えます。関連しそうな文書を下に表示します。"


def answer_question(question: str, retrieved: dict[str, str], call_llm) -> dict:
    # call_llm は RagAnswer を返す関数（構造化出力でパース済み）
    ans = call_llm(question, retrieved)
    verdict = verify_citations(ans, retrieved)

    if ans.insufficient or not verdict.ok:
        return {
            "answer": ABSTAIN,
            "citations": [],
            "candidates": list(retrieved),
            "abstained": True,
            "reasons": verdict.reasons,
        }
    return {
        "answer": ans.answer,
        "citations": [c.chunk_id for c in ans.citations],
        "abstained": False,
        "reasons": [],
    }
```

`call_llm` を引数にしているのは、テストで偽物に差し替えるためです。マルチテナント構成なら、`retrieved` を作る時点でテナントと権限で絞り込み済みであることが前提です。検証側は「渡された集合の外は全部不正」と扱うだけで、権限の越境も同時に弾けます。

## 検証に落ちた回答をどう扱うか：再生成より「控える」を選ぶ理由

検証に落ちたとき、選択肢は大きく2つあります。再生成するか、控えるかです。私なら、既定は「控える」にします。理由は3つです。

- 再生成は遅く、コストも増える。しかも2回目で直る保証がない
- 検証を通るまで試行すると、通りやすい回答が選ばれてしまい、検証の意味が薄れる
- 引用が壊れた原因は、検索結果がそもそも質問に合っていないことが多い。その場合は何度回しても同じ

控えるときは、ただ拒否するのではなく、検索で取れた候補文書を提示するのが実用的です。上のコードの `candidates` がそれです。ユーザーは自分で文書を開けます。

1回だけ再試行を許す設計も、あり得ます。その場合は、再試行の回数と成功率をログに残し、効果が出ているかを数字で判断してください。効果が薄ければ外します。

## 評価用質問に組み込んで退行を検知する

検証関数は純粋関数なので、まず単体テストで失敗パターンを固定します。

```python:test_verify.py
import pytest

from schema import Citation, RagAnswer
from verify import verify_citations

RETRIEVED = {
    "S1": "有給休暇は入社6か月後に10日付与されます。",
    "S2": "申請は勤怠システムから行います。",
}


def make(answer, ids, quote="有給休暇は入社6か月後に10日付与", insufficient=False):
    return RagAnswer(
        answer=answer,
        citations=[Citation(chunk_id=i, quote=quote) for i in ids],
        insufficient=insufficient,
    )


@pytest.mark.parametrize(
    "ans, expected",
    [
        (make("10日付与されます。[S1]", ["S1"]), "ok"),
        (make("10日付与されます。[S9]", ["S9"]), "unknown_id"),
        (make("10日付与されます。[S1]", ["S1", "S2"]), "marker_mismatch"),
        (make("10日付与されます。", []), "no_citations"),
        (make("20日付与されます。[S1]", ["S1"], quote="20日付与されます"), "quote_not_found"),
    ],
)
def test_verify(ans, expected):
    v = verify_citations(ans, RETRIEVED)
    if expected == "ok":
        assert v.ok
    else:
        assert not v.ok
        assert any(r.startswith(expected) for r in v.reasons)
```

次に、評価用の質問データセットに組み込みます。私が参加した案件でも、評価用データセットで品質を検証していました。ここに引用の指標を足すと、プロンプトやモデルを変えたときの退行に気づけます。

評価データには、質問に加えて次を持たせるのがよいと考えます。

- 期待する参照元のチャンクID（複数可）
- 回答を控えるべき質問か（資料に答えが無い質問を意図的に混ぜる）

集計する指標は次の3つです。

- 引用検証の通過率（目標は100%。1件でも落ちたらCIを失敗させる）
- 期待する参照元が引用に含まれる割合（根拠の的中度）
- 控えるべき質問で実際に控えた割合

ここで重要なのは、通過率だけを見ないことです。何でも控えるシステムは通過率が100%になります。控える率と、的中度を必ず並べて見てください。

また、IDの実在検証は「根拠付き回答の最低条件」を守るものです。回答が文書の内容を正しく反映しているかは、別の評価が要ります。たとえば、期待する回答の要点を評価データに持たせ、人手か別の判定で確認します。この二層に分けると、責務が混ざりません。

## 本番運用で私が入れるログと監視

私なら、1リクエストにつき次の項目を構造化ログに残します。

```python:logging_example.py
import json
import logging

logger = logging.getLogger("rag.citation")


def log_result(request_id, tenant_id, prompt_version, model, retrieved_ids, result):
    logger.info(
        json.dumps(
            {
                "request_id": request_id,
                "tenant_id": tenant_id,
                "prompt_version": prompt_version,
                "model": model,
                "retrieved_ids": retrieved_ids,
                "cited_ids": result["citations"],
                "abstained": result["abstained"],
                "reasons": result["reasons"],
            },
            ensure_ascii=False,
        )
    )
```

質問文や回答本文をログに残すかは、個人情報や機密の扱いに関わります。組織の方針に合わせて、マスキングか保存期間を決めてください。

監視では、次の2つの比率を時系列で見ます。

- 検証失敗率：上がったら、プロンプトやモデルの変更、検索結果の形式変更を疑う
- 控え率：急に上がれば検索の劣化、急に下がれば検証の抜けを疑う

失敗理由（`unknown_id`、`marker_mismatch` など）別に集計すると、原因の切り分けが速くなります。`prompt_version` と `model` を残しておくのは、変更と失敗率の上昇を結び付けるためです。

## まとめ

- LLMにURLや文書名を書かせず、リクエスト単位のIDだけを引用させる
- 検証は、今回の検索結果の集合との照合を純粋関数で行う
- 落ちた回答は再生成せず、控えて候補文書を示すことを既定にする
- 失敗パターンを単体テストで固定し、評価データで通過率・的中度・控え率を並べて見る
- IDの実在検証は最低条件である。内容の正しさは別の評価で見る

---

私は「AIチャットボット・社内文書検索（RAG）」をお仕事としてお受けしています。参照元の検証や回答を控える設計は、社内文書検索を安心して使える品質にするための要所です。
→ [AIチャットボット・社内文書検索（RAG）について](https://shanaiai.com/services/ai-chatbot/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
