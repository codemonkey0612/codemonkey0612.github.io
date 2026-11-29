---
title: RAGの回答をテストで守る：チャンク分割を変えても品質が落ちないか、評価用質問で比較する実装
emoji: 🧪
type: tech
topics:
  - rag
  - python
  - llm
  - evaluation
published: true
published_at: 2026-12-01 09:00
---

チャンク分割を変えるときは、評価用の質問セットを固定して、変更前後の Recall@k と MRR を同じ条件で並べるのが安全です。この記事では、そのための質問データの作り方と、動く Python コード、採用・却下の基準の決め方を示します。社内文書 RAG を運用していて、チャンクサイズの調整を感覚で済ませている方に向けた内容です。

私は社内文書を対象にした RAG の案件で、評価用の質問データを使い、検索精度と回答品質の改善を繰り返してきました。以下の判定基準は、その経験を踏まえて「私ならこう決める」という形で書きます。具体的な数値のしきい値は一例であり、案件ごとに決め直してください。

## チャンク分割を「なんとなく」変えると何が起きるか

チャンクサイズを 500 文字から 1000 文字に変えると、直感的には「文脈が増えて良くなりそう」に思えます。しかし実際には、次のような変化が同時に起きます。

- 長い文書の末尾にある条件文が、前の段落と同じチャンクに入って検索にヒットしやすくなる
- 一方で、1 つのチャンクに複数の話題が混ざり、埋め込みベクトルがぼやける
- 表や箇条書きが途中で切れ、答えの根拠が 2 つのチャンクに分かれる
- LLM に渡す文脈が長くなり、関係ない記述に引きずられる

数件の質問を手で試すだけでは、改善した質問しか目に入りません。悪化した質問は気づかれないまま本番に入ります。だから、変更の前後を同じ質問セットで機械的に比べる仕組みが要ります。

## 比較に使う評価用質問セットの作り方（正解の参照元を持たせる）

ポイントは、質問ごとに「正解の参照元」を持たせることです。回答文の出来を人が読んで採点するより、「正しい文書の正しい箇所が上位に出たか」を測るほうが、チャンク分割の評価には向いています。

### 参照元は「文書ID＋根拠テキスト」で持つ

チャンクの ID で正解を持たせると、分割を変えた瞬間に使えなくなります。そこで、文書 ID と、根拠となる原文の一節（アンカー文字列）を持たせます。ヒット判定は「検索で返ったチャンクが、同じ文書で、かつアンカーを含むか」で行います。

```jsonl:eval_set.jsonl
{"id": "q001", "question": "経費精算の申請期限はいつですか", "doc_id": "expense_policy", "anchor": "申請は発生月の翌月5営業日まで", "answerable": true}
{"id": "q002", "question": "在宅勤務中の通信費は支給されますか", "doc_id": "remote_work", "anchor": "通信費として月額", "answerable": true}
{"id": "q003", "question": "社長の好きな食べ物は何ですか", "doc_id": null, "anchor": null, "answerable": false}
```

`answerable: false` の質問も必ず混ぜます。文書に答えがない質問で、システムが「分からない」と控えられるかを見るためです。

### 質問の集め方

- 実際の問い合わせログや、現場担当者が出した質問を優先する
- 文書から LLM に質問を作らせる場合も、アンカーは必ず人が確認する
- 言い換え（文書中の語と違う表現）の質問を一定数入れる
- 文書の種類（規程、マニュアル、議事録など）ごとに偏りなく集める

件数の目安は、最初は 50〜100 件でも構いません。少なくとも、分割変更で差が出た質問を個別に見られる量にしておくのが大事です。

## Pythonで分割設定ごとにRecall@kとMRRを並べて測る

ここでは、分割設定を複数用意し、各設定でインデックスを作って検索結果を評価します。埋め込みとベクトル検索は差し替え可能な関数にして、本番の実装に合わせられるようにします。

### 指標の定義

- Recall@k：上位 k 件のチャンクに正解の参照元が 1 つでも含まれた質問の割合
- MRR：正解が最初に現れた順位の逆数の平均。含まれなければ 0

### 分割と評価のコード

```python:chunk_eval.py
import json
import math
from dataclasses import dataclass


@dataclass(frozen=True)
class ChunkConfig:
    name: str
    size: int      # 文字数
    overlap: int   # 重なり文字数


def split_text(text: str, cfg: ChunkConfig) -> list[str]:
    """固定長で分割する。本番の分割器に差し替えて使う。"""
    step = cfg.size - cfg.overlap
    if step <= 0:
        raise ValueError("overlap は size より小さくしてください")
    return [text[i:i + cfg.size] for i in range(0, len(text), step)]


def load_jsonl(path: str) -> list[dict]:
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def is_hit(chunk: dict, item: dict) -> bool:
    """同じ文書で、かつアンカー文字列を含めば正解とみなす。"""
    return chunk["doc_id"] == item["doc_id"] and item["anchor"] in chunk["text"]


def evaluate(items, search, k=5):
    """search(question, k) は [{"doc_id":..., "text":...}, ...] を返す関数。"""
    answerable = [x for x in items if x["answerable"]]
    hits, rr_sum = 0, 0.0
    misses = []
    for item in answerable:
        results = search(item["question"], k)
        rank = next(
            (i + 1 for i, c in enumerate(results) if is_hit(c, item)), None
        )
        if rank is None:
            misses.append(item["id"])
        else:
            hits += 1
            rr_sum += 1.0 / rank
    n = len(answerable)
    return {
        "recall@k": hits / n,
        "mrr": rr_sum / n,
        "misses": misses,
    }
```

`is_hit` が肝です。アンカーが 2 つのチャンクに分かれて切れると、どちらにも含まれず不正解になります。これは「分割が根拠を壊した」という悪化の検出そのものなので、あえてこのまま使います。

### 設定ごとに並べる

```python:run_compare.py
from chunk_eval import ChunkConfig, split_text, load_jsonl, evaluate

CONFIGS = [
    ChunkConfig("base_500_50", 500, 50),
    ChunkConfig("size_800_100", 800, 100),
    ChunkConfig("size_300_30", 300, 30),
]


def build_search(docs: dict[str, str], cfg: ChunkConfig):
    chunks = []
    for doc_id, text in docs.items():
        for t in split_text(text, cfg):
            chunks.append({"doc_id": doc_id, "text": t})
    # ここで chunks を埋め込み、ベクトルストアに投入する。
    # 以下は検索関数を返す想定のスタブ。
    def search(question: str, k: int):
        raise NotImplementedError("本番の検索処理に置き換える")
    return search


def main(docs: dict[str, str]):
    items = load_jsonl("eval_set.jsonl")
    print(f"{'config':<14}{'recall@5':>10}{'mrr':>8}")
    for cfg in CONFIGS:
        search = build_search(docs, cfg)
        r = evaluate(items, search, k=5)
        print(f"{cfg.name:<14}{r['recall@k']:>10.3f}{r['mrr']:>8.3f}")
```

`build_search` の中身は、ベクトル検索の実装（pgvector など）に差し替えてください。重要なのは、質問セット・埋め込みモデル・k を固定し、変えるのはチャンク設定だけにすることです。複数の要素を同時に変えると、どれが効いたか分からなくなります。

## 参照元の外れ・「分からない」判定の悪化も同時に見る

Recall@k と MRR だけでは、チャンク変更による別の悪化を見逃します。回答の参照元表示や、情報不足のときに回答を控える仕組みを持つ RAG なら、次の 2 点も同じ表に並べます。

### 参照元の外れ

最終的に回答へ表示した参照元が、正解の文書と一致しているかを測ります。検索で正解が 5 位に入っていても、回答が 1 位の無関係なチャンクを引用していれば、利用者には誤った根拠が見えます。

```python:answer_eval.py
def eval_answers(items, answer_fn):
    """answer_fn(question) -> {"text": str, "sources": [chunk dict], "abstained": bool}"""
    ans = [x for x in items if x["answerable"]]
    unans = [x for x in items if not x["answerable"]]

    src_ok = 0
    wrongly_abstained = 0
    for it in ans:
        out = answer_fn(it["question"])
        if out["abstained"]:
            wrongly_abstained += 1
        elif any(
            s["doc_id"] == it["doc_id"] and it["anchor"] in s["text"]
            for s in out["sources"]
        ):
            src_ok += 1

    correctly_abstained = sum(
        1 for it in unans if answer_fn(it["question"])["abstained"]
    )
    return {
        "source_accuracy": src_ok / len(ans),
        "over_abstain_rate": wrongly_abstained / len(ans),
        "abstain_recall": correctly_abstained / max(len(unans), 1),
    }
```

- source_accuracy：回答の参照元に正解の根拠が含まれた割合
- over_abstain_rate：答えられる質問で控えてしまった割合
- abstain_recall：答えのない質問でちゃんと控えられた割合

チャンクを小さくすると、検索スコアが全体に下がり、「分からない」の判定が増えがちです。大きくすると逆に、無関係な文脈があっても答えようとして、abstain_recall が下がることがあります。これは一般的な傾向であり、自分のデータで確認するのが前提です。

LLM を呼ぶ評価はコストと揺らぎがあります。そこで私なら、検索指標で候補を絞ってから、残った 2〜3 設定だけでこの回答評価を回します。

## 採用・却下の基準を先に決める：私ならこうする

結果を見てから基準を決めると、望む結論に合わせた基準になりがちです。私なら、比較の実行前に次のようなルールを書き出します。数値は例です。

- 採用の条件：Recall@5 が現行より下がらず、MRR が現行以上
- 必須の非悪化：source_accuracy と abstain_recall が、現行より 2 ポイント以上下がらない
- 個別質問の確認：現行で正解だったのに新設定で外れた質問を一覧にし、全件を目視する
- 却下の条件：上の条件を 1 つでも割ったら、他の指標が良くても却下
- 同点のとき：チャンク数が少なく、インデックスが小さいほうを選ぶ

特に「現行で当たっていたのに外れた質問」の一覧は重要です。平均が上がっても、特定の文書種別だけが壊れていることがあります。文書種別ごとに集計も出しておくと判断しやすくなります。

```python:regression.py
def regressions(base_misses: list[str], new_misses: list[str]) -> list[str]:
    """現行では当たっていたが、新設定で外れた質問ID。"""
    return sorted(set(new_misses) - set(base_misses))
```

質問数が少ないと、1 問の差が数ポイントになります。差が小さいときは「改善した」と言い切らず、質問を追加して再測定するのが誠実です。

## 本番に入れる前の確認と、運用での再評価

### 本番前の確認

- 評価セットに含まれない質問でも、数件を手で試して極端な破綻がないか見る
- 再インデックスの所要時間とコスト、ストレージ量を見積もる
- 旧インデックスを残し、すぐ戻せる状態で切り替える
- マルチテナントなら、分割変更が権限や分離の条件に影響しないことを確認する

### 運用での再評価

文書は増え、書き方も変わります。評価は一度きりにせず、次のタイミングで回します。

- チャンク設定、埋め込みモデル、検索パラメータを変えるとき
- 新しい種類の文書を大量に取り込むとき
- 利用者から「見当違いな回答」の報告があったとき

報告された質問は、正解の参照元を付けて評価セットに追加します。こうすると、同じ失敗を二度と見逃さない回帰テストになります。CI で `run_compare.py` を走らせ、基準を割ったら失敗にする運用もできます。

## まとめ

- チャンク分割の変更は、固定した評価用質問セットで前後比較する
- 正解はチャンク ID ではなく「文書ID＋アンカー文字列」で持つ
- Recall@k と MRR に加え、参照元の正しさと「分からない」判定も見る
- 採用・却下の基準は、結果を見る前に決めて書き出す
- 現行で当たっていた質問の退行を必ず目視し、運用中も質問を足し続ける

---
私は「AIチャットボット・社内文書検索（RAG）」をお仕事としてお受けしています。チャンク分割の変更を評価用質問セットで検証する仕組みは、RAG の品質を保ちながら改善を続けるために欠かせないと考えています。
→ [AIチャットボット・社内文書検索（RAG）について](https://shanaiai.com/services/ai-chatbot/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
