---
title: RAGの回答を「分からない」で止める：根拠不足の判定をPythonで実装し、評価用質問で閾値を決める
emoji: 🛑
type: tech
topics:
  - rag
  - python
  - llm
  - ai
published: false
---

<!-- autopilot: not published, these checks still failed:
- textlint (line 16): 文末が"。"で終わっていません。
理由: 句点は文の境界を明確にし、読み手の理解を助けます
修正: 適切な文末表現で文を完結させ、句点を追加してください
例: 「〜です。」「〜ます。」「〜でした。」など
- textlint (line 143): 文中に逆接の接続助詞 "が" が二回以上使われています。
-->

:::message
この記事のコードは、検索スコアを「大きいほど近い」コサイン類似度として扱います。数値の閾値はあくまで例です。埋め込みモデルやチャンク設計が変われば適切な値も変わるので、必ず自分のデータで決め直してください。
:::

社内文書RAGで「根拠が足りないときはLLMを呼ばずに断る」判定を、検索スコア・ヒット件数・参照元数の3条件でPython実装します。閾値は評価用質問から、誤回答率を抑えつつ誤拒否率が最小になる組み合わせとして選びます。RAGを社内に出す前に、誤回答をどう減らすか悩んでいるエンジニア向けの記事です。

## なぜ「答えない」をLLMのプロンプトだけに任せないのか

「文脈に答えがなければ『分かりません』と答えてください」とプロンプトに書く方法は、手軽で最初の一手としては有効です。ただ、私はこれだけに頼るのは避けます。理由は3つあります。

- 判断がモデル任せで、同じ入力でも結果が揺れうる。閾値のように数値で調整できない
- 関連はするが答えを含まない文書が渡されると、もっともらしく補完してしまうことがある
- 断る場合でもLLM呼び出しのコストと待ち時間が発生する

検索結果は生成の前に手元にあります。そこで「根拠が足りない」を決定的なコードで判定し、足りなければLLMに渡さず定型文を返します。こうすれば挙動はテスト可能になり、ログにも理由が残ります。プロンプトの指示は、ゲートを通った後の保険として併用します。

私が関わった中堅企業向けのRAG文書解析システム開発でも、情報が足りないときは回答を控える仕組みにし、回答には参照元を表示していました。評価用の質問データで検索精度と回答品質の改善を繰り返す進め方も同じです。この記事は、その考え方を一般化して書き直したものです。

## 判定の設計：検索スコア・ヒット件数・参照元の3条件

判定は次の3条件をすべて満たしたときだけ「根拠あり」とします。

- 最上位スコアが `top_score` 以上である。1位すら遠いなら、範囲外の質問の可能性が高い
- `hit_score` 以上のチャンクが `min_hits` 件以上ある。1件だけ偶然近いチャンクを拾った場合を弾く
- そのチャンクが `min_sources` 個以上の異なる参照元(文書)にまたがる。文書をまたぐ裏付けを求めたいときに使う

`min_sources` を1にすれば、単一文書で完結する質問も通ります。規程類のように1文書に答えが載る領域では1、複数文書の突き合わせが必要な領域では2以上にします。

3条件を分けておく利点は、拒否理由をログに残せることです。「スコアが低くて断った」のか「件数が足りずに断った」のかで、直すべき場所が変わります。前者は文書の欠落、後者はチャンク分割や検索件数の問題を疑えます。

## Pythonでの実装：生成前に止めるゲート

標準ライブラリだけで書きます。検索とLLM呼び出しは関数として外から渡すので、どのベクトルDBやLLMでも使えます。

```python:gate.py
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable

REFUSAL_TEXT = (
    "社内文書の中に、ご質問に答えるための十分な根拠が見つかりませんでした。"
    "言い換えるか、担当部署へご確認ください。"
)


@dataclass(frozen=True)
class Hit:
    chunk_id: str
    source: str   # 参照元の文書ID
    score: float  # コサイン類似度(大きいほど近い)
    text: str


@dataclass(frozen=True)
class GateConfig:
    top_score: float = 0.45
    hit_score: float = 0.35
    min_hits: int = 2
    min_sources: int = 1


@dataclass(frozen=True)
class GateResult:
    passed: bool
    reason: str
    hits: list[Hit] = field(default_factory=list)  # 生成に渡す根拠チャンク


def check_evidence(hits: list[Hit], cfg: GateConfig) -> GateResult:
    ranked = sorted(hits, key=lambda h: h.score, reverse=True)
    if not ranked:
        return GateResult(False, "no_hits")
    if ranked[0].score < cfg.top_score:
        return GateResult(False, "low_top_score")

    strong = [h for h in ranked if h.score >= cfg.hit_score]
    if len(strong) < cfg.min_hits:
        return GateResult(False, "few_hits")
    if len({h.source for h in strong}) < cfg.min_sources:
        return GateResult(False, "few_sources")
    return GateResult(True, "ok", strong)


def answer(
    question: str,
    retrieve: Callable[[str], list[Hit]],
    generate: Callable[[str, list[Hit]], str],
    cfg: GateConfig,
) -> dict:
    hits = retrieve(question)
    result = check_evidence(hits, cfg)
    top = max((h.score for h in hits), default=None)
    if not result.passed:
        return {"refused": True, "reason": result.reason,
                "answer": REFUSAL_TEXT, "sources": [], "top_score": top}

    text = generate(question, result.hits)
    sources = sorted({h.source for h in result.hits})
    return {"refused": False, "reason": "ok",
            "answer": text, "sources": sources, "top_score": top}
```

ポイントは次の3つです。

- `check_evidence` は副作用のない純粋関数にしてある。評価スクリプトからそのまま再利用できる
- LLMに渡すのは閾値を超えた `strong` だけにする。弱い関連チャンクを混ぜると、補完の材料を与えることになる
- 拒否時も `reason` と `top_score` を返す。後でログ集計に使う

`generate` 側のプロンプトにも「渡した文脈に書かれていないことは答えない」と入れておきます。ゲートが主、プロンプトは保険という役割分担です。

## 評価用質問で閾値を決める：答えるべき質問と答えるべきでない質問

閾値は勘で決めず、評価用の質問セットで決めます。ここで重要なのは、答えられる質問だけでなく、答えるべきでない質問も用意することです。

### 評価セットの作り方

JSONLで1行1質問にします。

```json:eval.jsonl
{"question": "経費精算の申請期限は?", "answerable": true}
{"question": "リモートワーク手当の支給条件は?", "answerable": true}
{"question": "来期の全社売上目標は?", "answerable": false}
{"question": "海外出張の日当はいくら?", "answerable": false}
```

答えるべきでない質問は、次の3種類を混ぜます。

- 完全な範囲外(社内文書と無関係な雑談や一般知識)
- 近いが載っていない質問(話題は文書にあるが、問われた事項は書かれていない)
- 古い情報や廃止済みの規程を尋ねる質問

2番目が最も難しく、誤回答の主因になりやすい類型です。ここを厚めに作ります。件数は、まず各30〜50問程度から始めて、運用で増やすのが現実的です。少数だと数%の差が誤差に埋もれるので、比率は幅を持って読みます。

### 閾値を総当たりで探す

検索は質問ごとに1回だけ実行して結果を保持し、閾値の組み合わせだけを変えて判定します。LLMを呼ばないので、何百通り試しても速くて無料です。

```python:tune.py
import itertools
import json
from dataclasses import dataclass

from gate import GateConfig, Hit, check_evidence


@dataclass
class Row:
    question: str
    answerable: bool
    hits: list[Hit]


def load_rows(path: str, retrieve) -> list[Row]:
    rows = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            d = json.loads(line)
            rows.append(Row(d["question"], d["answerable"],
                            retrieve(d["question"])))
    return rows


def metrics(rows: list[Row], cfg: GateConfig) -> dict:
    pos = [r for r in rows if r.answerable]
    neg = [r for r in rows if not r.answerable]
    refused_pos = sum(not check_evidence(r.hits, cfg).passed for r in pos)
    passed_neg = sum(check_evidence(r.hits, cfg).passed for r in neg)
    return {
        "false_refusal": refused_pos / len(pos),  # 誤拒否率
        "false_answer": passed_neg / len(neg),    # 誤回答(通過)率
    }


def sweep(rows: list[Row], max_false_answer: float = 0.05):
    grid = itertools.product(
        [0.35, 0.40, 0.45, 0.50, 0.55],   # top_score
        [0.25, 0.30, 0.35, 0.40],         # hit_score
        [1, 2, 3],                        # min_hits
        [1, 2],                           # min_sources
    )
    results = []
    for top, hit, n, s in grid:
        if hit > top:
            continue
        cfg = GateConfig(top, hit, n, s)
        results.append((cfg, metrics(rows, cfg)))

    ok = [r for r in results if r[1]["false_answer"] <= max_false_answer]
    ok.sort(key=lambda r: (r[1]["false_refusal"], -r[0].top_score))
    return ok, results
```

`retrieve` は本番と同じ検索関数を渡します。評価と本番で検索条件(件数、フィルタ、クエリ変換)が違うと、決めた閾値が意味を失います。

選び方は「誤回答率の上限を先に決め、その範囲で誤拒否率が最小の組み合わせを採る」です。社内文書の誤回答は誤情報の流通につながるので、私なら上限を厳しく置きます。ここでの `0.05` は例です。上限の値は、業務で誤りがどれだけ許されるかで決めてください。

なお「通過した」ことは「正しく答えた」ことを意味しません。`false_answer` は、答えるべきでない質問にLLMが呼ばれてしまう割合です。通過した後の回答の正しさは、別途、正解付きの質問で評価します。

## 誤拒否と誤回答のトレードオフ、運用で見るログ

閾値を上げると誤回答は減ります。その一方で、答えられる質問まで断る誤拒否は増えます。下げるとその逆です。両者は同時には減らせません。だから `sweep` の出力は1つの最適解ではなく、候補の一覧として眺めます。

- 同じ誤回答率なら、`min_hits` を上げたほうが `top_score` を上げるより誤拒否が少ないことがある
- スコアの分布が重なっていると、どの閾値でも両立しない。この場合は閾値ではなく検索側(分割、クエリ、再ランキング)を直す
- 誤拒否された質問を読むと、文書がそもそも未登録だったという発見が多い

運用ではゲートの結果を構造化ログに残します。

```python:logging_example.py
import json
import logging

logger = logging.getLogger("rag.gate")


def log_gate(question_id: str, res: dict, cfg) -> None:
    logger.info(json.dumps({
        "question_id": question_id,
        "refused": res["refused"],
        "reason": res["reason"],
        "top_score": res["top_score"],
        "sources": res["sources"],
        "cfg": {"top": cfg.top_score, "hit": cfg.hit_score,
                "n": cfg.min_hits, "s": cfg.min_sources},
    }, ensure_ascii=False))
```

質問文そのものは個人情報や機密を含みうるため、保存の可否と保持期間は組織の規程に合わせてください。見るべき指標は次のとおりです。

- 拒否率の推移と、`reason` ごとの内訳
- 拒否された質問の上位スコアの分布。閾値ぎりぎりの質問が多ければ見直しの合図になる
- 利用者が「役に立たなかった」と返した回答のスコア。通過した低スコア側に偏っていないか

### 落とし穴

- 埋め込みモデルを変えるとスコアの分布が変わる。閾値は使い回さず、評価をやり直す
- ベクトル検索とキーワード検索を混ぜたハイブリッド検索では、融合後のスコアが類似度ではなく順位ベースのことがある。その場合は元のコサイン類似度を別に保持して判定に使う
- 文書の更新で分布は動く。評価セットは一度作って終わりにしない
- 評価セットを閾値決定にだけ使うと過学習する。決定用と確認用に分けておくと安全

## 私なら本番でこうする：閾値の見直しと参照元表示との組み合わせ

私なら、最初は誤回答を厳しめに抑えた閾値でリリースします。誤拒否は後から緩められます。誤回答で失われた信頼は戻しにくいからです。

そのうえで、拒否の返答を行き止まりにしません。拒否時にも、スコアが閾値未満の上位候補を「関連しそうな文書」として別枠で示します。本文の回答には使わず、利用者が自分で確認する入口にするだけです。通過した回答には、使ったチャンクの参照元を必ず表示します。参照元が見えれば、ゲートをすり抜けた誤回答も利用者が気づけます。ゲートと参照元表示は、片方だけより組み合わせたほうが効きます。

AIエージェントのマルチテナントSaaS開発でも、回答の参照元表示、ログ管理、評価用データセットでの品質検証を整備しました。これらは互いに支え合う部品です。ログがあるから閾値を見直せます。評価セットがあるから、見直しの良し悪しを数字で確かめられます。

見直しは、たとえば月1回、拒否ログから誤拒否だった質問を評価セットの「答えるべき質問」に、誤回答の報告を「答えるべきでない質問」に追加し、`sweep` を再実行する流れにします。

## まとめ

- 「答えない」の判定は、プロンプトだけでなく、生成前のコードでも持つ
- 判定は、最上位スコア・ヒット件数・参照元数の3条件に分け、拒否理由をログに残す
- 閾値は、答えるべき質問と答えるべきでない質問の評価セットで総当たりし、誤回答率の上限内で誤拒否率が最小のものを選ぶ
- 埋め込みモデルや文書が変わったら評価をやり直し、参照元表示と組み合わせて運用する

---

私は「AIチャットボット・社内文書検索（RAG）」をお仕事としてお受けしています。根拠不足で回答を控える判定と評価用質問による閾値設計は、社内文書RAGの誤回答対策としてご支援できる範囲です。
→ [AIチャットボット・社内文書検索（RAG）について](https://shanaiai.com/services/ai-chatbot/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
