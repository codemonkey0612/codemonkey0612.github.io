---
title: RAGの「検索→生成」を2段階で評価する：検索ミスと生成ミスをPythonで切り分ける
emoji: 🔍
type: tech
topics:
  - rag
  - python
  - llm
  - evaluation
published: true
published_at: 2026-12-10 09:00
---

RAGの回答が間違ったとき、原因を「検索ミス」と「生成ミス」に分けて数えると、直す場所が一目で決まります。この記事では、評価用質問に正解文書と回答の要点を持たせ、4分類に集計するPythonコードを示します。RAGを運用していて「精度が上がらない」と感じているエンジニア向けです。

## 「回答が間違い」を1つの精度で見てはいけない理由

たとえば「正答率が一つの数字で出ている」だけでは、何を直せばよいか分かりません。RAGは「検索→生成」の2段で動いており、間違いの原因は次のどちらかです。

- 検索ミス：必要な文書がLLMに渡っていない。
- 生成ミス：必要な文書は渡っているのに、LLMが答えを外した。

前者にプロンプトを足しても効きません。後者に埋め込みモデルの変更を試しても効きません。一つの精度にまとめると、効かない改善を繰り返すことになります。

私はRAGの文書解析システムやマルチテナントSaaSの開発で、評価用の質問データを使った検索精度と回答品質の確認に携わりました。ここから先は、その経験を踏まえて「私ならこうします」という設計の話です。個々の案件の具体的な数値や手順は、本記事では扱いません。

## 評価用質問に持たせる正解情報

評価用質問には、質問文だけでなく次の2つを持たせます。

- 正解文書のID（複数可）
- 期待する回答の要点（キーポイント）

回答全文を正解にすると、言い回しの違いで不一致になります。要点を短い語句で持つ方が安定します。また「文書に答えがない質問」も混ぜます。その場合は正解文書を空にし、回答を控えることを期待値にします。

```python:eval_set.py
from dataclasses import dataclass, field

@dataclass
class EvalCase:
    qid: str
    question: str
    gold_doc_ids: list[str]          # 空なら「答えなし」の質問
    key_points: list[str] = field(default_factory=list)

CASES = [
    EvalCase(
        qid="q001",
        question="経費精算の締め日はいつですか？",
        gold_doc_ids=["policy_expense_v3"],
        key_points=["毎月25日"],
    ),
    EvalCase(
        qid="q002",
        question="社員の誕生日の祝い金はいくらですか？",
        gold_doc_ids=[],
        key_points=[],
    ),
]
```

`gold_doc_ids` はチャンク単位ではなく文書単位にすると、分割方法を変えても評価セットを作り直さずに済みます。

## 検索ミスの判定：正解文書が上位の件数内に入っているか

正解文書がすべて検索結果の上位の指定件数（引数 `top_n`）に含まれていれば「検索ヒット」とします。1つでも含まれればよしとする緩い基準にする方法もありますが、ここでは一貫して「すべて含む」基準を使います。

```python:judge_retrieval.py
def retrieval_hit(retrieved_doc_ids: list[str],
                  gold_doc_ids: list[str], top_n: int = 5) -> bool:
    if not gold_doc_ids:      # 答えなし質問は検索の正誤を問わない
        return True
    top = set(retrieved_doc_ids[:top_n])
    return all(g in top for g in gold_doc_ids)
```

`retrieved_doc_ids` はチャンクIDではなく、チャンクの親文書IDを順位順に並べたものです。同じ文書が重複する場合は先に重複を除いてから上位を取ると、実際にLLMへ渡る情報量とずれにくくなります。`top_n` は本番でLLMに渡す件数と必ず揃えます。

## 生成ミスの判定：検索は当たったのに答えを外した場合

要点の一致判定は、まず文字列の包含で始めるのが手堅いです。表記ゆれが多い領域だけ、LLMによる判定を足します。

```python:judge_generation.py
import unicodedata

def norm(s: str) -> str:
    return unicodedata.normalize("NFKC", s).replace(" ", "").lower()

def answer_ok(answer: str, key_points: list[str],
              gold_doc_ids: list[str], abstained: bool) -> bool:
    if not gold_doc_ids:       # 答えなし質問は、回答を控えたら正解
        return abstained
    if abstained:
        return False
    a = norm(answer)
    return all(norm(p) in a for p in key_points)
```

`unicodedata.normalize("NFKC", ...)` で全角半角の差を吸収しています。`abstained` は「分かりません」等の回答を控えたかのフラグで、アプリ側で判定できるようにしておきます。LLM判定を使う場合は、判定用モデルの誤りも混ざるため、少数を人手で見て一致率を確認します。

## 4分類の集計コードと、直す順番の決め方

検索の成否と生成の成否を掛け合わせ、4つに分類します。

- 検索OK・生成OK：正常
- 検索OK・生成NG：生成ミス（プロンプト、モデル、コンテキスト構成）
- 検索NG・生成OK：たまたま正解（要注意）
- 検索NG・生成NG：検索ミス（分割、埋め込み、クエリ、フィルタ）

```python:run_eval.py
from collections import Counter
from eval_set import CASES
from judge_retrieval import retrieval_hit
from judge_generation import answer_ok

def run(rag, top_n=5):
    """rag(question) -> (retrieved_doc_ids, answer, abstained)"""
    counts, failures = Counter(), []
    for c in CASES:
        docs, ans, abst = rag(c.question)
        r = retrieval_hit(docs, c.gold_doc_ids, top_n)
        g = answer_ok(ans, c.key_points, c.gold_doc_ids, abst)
        label = {
            (True, True): "ok",
            (True, False): "generation_miss",
            (False, True): "lucky",
            (False, False): "retrieval_miss",
        }[(r, g)]
        counts[label] += 1
        if label != "ok":
            failures.append((c.qid, label))
    total = sum(counts.values())
    for name, v in counts.items():
        print(f"{name}: {v}/{total}")
    return counts, failures
```

`rag` は自分のパイプラインを包む関数です。失敗した `qid` を必ず出力し、あとで実物を見られるようにします。

### 直す順番

私なら検索側から直します。検索で必要な文書が来ていなければ、生成側をどう調整しても上限が決まってしまうためです。

1. retrieval_missが多い場合は、チャンクの分割、メタデータ、クエリの書き換え、件数を見直す。
2. generation_missが多い場合は、プロンプト、コンテキストの並び順、引用指示、モデルを見直す。
3. luckyが多い場合は、評価セットか判定が甘い可能性を疑う。

比率が最も高い分類から手を付けます。どちらも少なければ、評価セットの質問数を増やします。

## 本番で私が決める運用：評価の回し方と失敗しやすい点

### 評価の回し方

- 分割、埋め込みモデル、プロンプト、LLMのいずれかを変えるたびに回す。一度に変えるのは1要素までにする。
- 結果は4分類の件数と失敗qidを保存し、変更前後で比較する。
- 本番のユーザーが実際に聞いた質問を、匿名化して評価セットに追加する。権限のある文書は、権限別に評価セットを分ける。
- 本番ログでも、参照元の表示とabstainの率を見ておく。

### 失敗しやすい点

- 評価セットが少なすぎると、数十問では1問で比率が大きく動く。分類ごとの件数も見る。
- 正解文書が古いと、文書更新のたびにIDや内容が変わる。評価セットも更新する。
- 質問が文書の言葉に寄りすぎると、実際のユーザーの言い換えに対応できない。言い換え版も作る。
- 合否基準を後から動かさないよう、先に閾値を決め、変更前後で固定する。
- 「答えなし」質問が無いと、幻覚を検出できない。必ず入れる。

## まとめ

RAGの評価は、検索と生成を分けて4分類で数えれば、直す場所が決まります。正解文書と回答の要点を評価セットに持たせ、検索側から順に直すのが私の基本方針です。まずは20〜30問から始め、運用の中で育ててください。

---

私は「AIチャットボット・社内文書検索（RAG）」をお仕事としてお受けしています。検索と生成を切り分ける評価の仕組みは、RAGを本番で改善し続けるための土台になります。
→ [AIチャットボット・社内文書検索（RAG）について](https://shanaiai.com/services/ai-chatbot/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
