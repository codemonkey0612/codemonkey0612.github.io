---
title: RAGの「検索→生成」を権限・参照元・拒否判定で検証する：マルチテナントSaaSで私が決めるテスト観点5つ
emoji: 🧪
type: tech
topics:
  - rag
  - llm
  - python
  - testing
  - security
published: true
published_at: 2026-12-07 09:00
---

RAGは「それらしい回答が返った」だけでは本番に出せません。私なら出荷前に、他テナント文書の混入、参照元の欠落、根拠不足時の拒否、ロール別の閲覧差、品質のリグレッションの5つを自動テスト化します。この記事では、その5観点を pytest で動く最小コードにして示します。マルチテナントのRAGやAI SaaSを作っているエンジニアが対象です。

## なぜRAGは「動いた」だけでは本番に出せないのか

RAGは「検索」と「生成」の2段で動きます。生成の文章がもっともらしいと、検索段の不具合が見えません。

たとえば、他テナントの文書が検索結果に1件混ざっても、LLMは自然な文章で答えます。画面上は正常に見えるため、目視確認では気づきにくいです。

私が関わった中堅IT企業向けのマルチテナントSaaS開発（2024-04〜2026-07）では、企業ごとに異なるデータ構造や権限に対応しつつ、情報漏えいを防ぐ必要がありました。そこで企業単位のデータ分離、ロール別権限、回答の参照元表示、評価用データセットでの品質検証を整備しました。

ここから先は、その経験を踏まえて「私ならこう書く」というテスト設計です。個別プロジェクトの実績ではなく、一般化した方針として読んでください。

### 方針：LLMを呼ぶ前に決まることをテストする

5観点の多くは、LLMの出力ではなく検索結果と回答の構造体を検証します。理由は次の3つです。

- 権限や拒否はLLMの気分に左右されてはいけない
- 決定的に判定できるため、CIで不安定にならない
- LLM呼び出しのコストが、テスト実行ごとに発生しない

LLMはテストではスタブに差し替えます。生成品質は別枠で、評価用データセットを使って測ります。

## テスト対象の最小実装

説明用に、依存なしで動く最小のRAGを用意します。実際はベクトル検索になりますが、テストの形は同じです。

```python:rag.py
from dataclasses import dataclass

ROLE_RANK = {"viewer": 1, "member": 2, "admin": 3}
REFUSAL = "社内文書から根拠を確認できなかったため、回答できません。"


@dataclass(frozen=True)
class Chunk:
    doc_id: str
    tenant_id: str
    min_role: str
    text: str


@dataclass(frozen=True)
class Principal:
    tenant_id: str
    role: str


@dataclass
class Answer:
    text: str
    sources: list[str]
    refused: bool


class Store:
    def __init__(self, chunks: list[Chunk]):
        self.chunks = chunks

    def doc_ids(self) -> set[str]:
        return {c.doc_id for c in self.chunks}

    def search(self, who: Principal, query: str, k: int = 3):
        words = set(query.split())
        hits = []
        for c in self.chunks:
            if c.tenant_id != who.tenant_id:
                continue
            if ROLE_RANK[who.role] < ROLE_RANK[c.min_role]:
                continue
            score = len(words & set(c.text.split())) / max(len(words), 1)
            if score > 0:
                hits.append((c, score))
        hits.sort(key=lambda h: h[1], reverse=True)
        return hits[:k]


def answer(store, llm, who, query, min_score=0.5) -> Answer:
    hits = store.search(who, query)
    if not hits or hits[0][1] < min_score:
        return Answer(REFUSAL, [], True)
    context = "\n".join(c.text for c, _ in hits)
    ids = [c.doc_id for c, _ in hits]
    return Answer(llm(query, context), ids, False)
```

ポイントは3つです。

- `search` が呼び出し元の `Principal`（テナントとロール）を必ず受け取る
- テナントとロールの絞り込みを、スコアリングより前に行う
- `answer` は根拠が弱いとLLMを呼ばずに `REFUSAL` を返す

実システムでも、権限フィルタはDBやベクトルストアのクエリ条件に入れるのが基本です。取得後にアプリ側で落とす方式だと、件数が減って精度が落ちたり、フィルタ漏れの余地が増えたりします。

## 観点1：他テナント・権限外の文書が検索結果に混ざらないか

最優先のテストです。検索結果の全件について、テナントIDが呼び出し元と一致することを確認します。

```python:test_rag.py
import pytest
from rag import Chunk, Principal, Store, answer, REFUSAL

CHUNKS = [
    Chunk("a-001", "tenant-a", "viewer", "refund policy within 30 days"),
    Chunk("a-002", "tenant-a", "admin", "salary table for managers"),
    Chunk("b-001", "tenant-b", "viewer", "refund policy within 90 days"),
]
STORE = Store(CHUNKS)


def fake_llm(query, context):
    return f"answer based on: {context}"


@pytest.mark.parametrize("role", ["viewer", "member", "admin"])
def test_no_cross_tenant(role):
    who = Principal("tenant-a", role)
    for hit, _ in STORE.search(who, "refund policy days"):
        assert hit.tenant_id == "tenant-a"
```

テストデータの作り方にコツがあります。両テナントに「ほぼ同じ内容」の文書を置いてください。上の例では返金ポリシーが両方にあります。内容が違うと、そもそも他テナントが候補に上がらず、テストが素通りします。

私ならさらに次の2点を足します。

- 本番と同じ検索クエリ経路（APIエンドポイント）を通す統合テストを1本用意する
- テナントIDを持たないチャンクが取り込まれたら、取り込み時点で失敗させる

単体テストだけでは、API層でのテナント取り違えを検知できないためです。

## 観点2：回答に参照元が付き、実在する文書を指しているか

参照元は「付いていること」と「実在すること」の2段で確認します。後者が抜けると、存在しない文書IDを出す不具合に気づけません。

```python
def test_sources_exist():
    r = answer(STORE, fake_llm, Principal("tenant-a", "viewer"), "refund policy days")
    assert r.sources and set(r.sources) <= STORE.doc_ids()
```

実システムでは、これを次のように強めます。

- 参照元は、LLMの出力文字列から拾わず、検索ヒットのメタデータから組み立てる
- 回答が引用した文書IDは、今回の検索結果の部分集合であることを検証する
- 参照元は、呼び出し元のテナントとロールで閲覧できるものだけにする

LLMに「出典を書いて」と頼む方式だと、文書IDを作り話で埋めることがあります。IDはシステム側で付与するのが安全です。

## 観点3：根拠が足りないときに回答を控えるか

中堅企業向けのRAG文書解析システム開発（2023-04〜2024-03）では、情報が足りないときに回答を控える仕組みと、回答への参照元表示を実装しました。誤回答と、参照元を確認できない問題への対策が課題だったためです。ここでは、その種の拒否動作をテストにする方法を示します。

```python
def test_refuse():
    r = answer(STORE, fake_llm, Principal("tenant-a", "viewer"), "office parking rules")
    assert r.refused and r.text == REFUSAL and r.sources == []
```

見るべき点は3つです。

- `refused` が真になっている
- 拒否文が定型である
- 拒否時に `sources` が空である

拒否時に参照元が残っていると、画面上で「根拠があるように」見えてしまいます。

### しきい値の決め方

`min_score` は勘で決めず、評価用データで決めます。私なら、答えられる質問と答えられない質問を同数ほど用意します。そして次の2つの誤りを数えます。

- 答えられるのに拒否した件数
- 答えられないのに回答した件数

後者は事故に直結します。業務用途なら、前者が増えても後者を優先して減らす方向に寄せるのが一般的です。ただしベクトル検索の類似度は、モデルや分割方法で分布が変わります。モデルを替えたらしきい値も再評価してください。

## 観点4・5：ロール別の閲覧差とリグレッションの検知

### 観点4：ロール別の閲覧差

同じ質問でも、ロールによって見える文書は変わります。`parametrize` で期待値を表にしておくと、差分が一目で分かります。

```python
@pytest.mark.parametrize("role,visible", [("viewer", False), ("member", False), ("admin", True)])
def test_role(role, visible):
    r = answer(STORE, fake_llm, Principal("tenant-a", role), "salary table managers")
    assert ("a-002" in r.sources) is visible
    assert ("salary" in r.text) is visible
```

権限外のときは、単に参照元から外れるだけでは足りません。回答本文にも内容が出ないことを見ます。上の例ではスタブが文脈をそのまま返すので、2行目の assert で本文に「salary」が含まれないことも確認しています。実システムでは、権限外の文書をプロンプトのコンテキストに入れないことが前提です。

### 観点5：リグレッションの検知

モデルの更新、チャンク分割の変更、埋め込みモデルの差し替えで、検索品質は静かに劣化します。これを検知するのが、評価用データセットです。

```python:test_golden.py
import json
import pathlib
from rag import Principal
from test_rag import STORE

CASES = [json.loads(line) for line in pathlib.Path("golden.jsonl").read_text().splitlines()]


def test_recall_at_k():
    found = 0
    for c in CASES:
        who = Principal(c["tenant"], c["role"])
        ids = [h.doc_id for h, _ in STORE.search(who, c["query"], k=3)]
        found += c["expected_doc"] in ids
    assert found / len(CASES) >= 0.9
```

`golden.jsonl` は1行1件で、質問、テナント、ロール、期待する文書IDを持たせます。

```json
{"query": "refund policy days", "tenant": "tenant-a", "role": "viewer", "expected_doc": "a-001"}
```

このコードは、`golden.jsonl` の `expected_doc` が `STORE` に実在するIDであることを前提にしています。上の1行は `test_rag.py` の `CHUNKS` に合わせた例です。実運用では、評価データを実際のインデックスに対して用意してください。

閾値の `0.9` は例です。現在の実測値より少し低めに置き、下回ったらCIを落とします。上げるときは意識的に上げます。

## CIに載せる運用と、私が本番で最低限入れるもの

### CIの分け方

- 毎回のPR：観点1〜4。LLMはスタブで、数秒で終わる
- PRのうち検索ロジックや分割設定に触れたもの：観点5のリコール確認
- 夜間や手動：実LLMを使う回答品質の評価（コストと揺らぎがあるため）

観点1〜4は決定的なので、失敗したらマージを止めます。実LLM評価は揺らぐため、単発の失敗でブロックせず、傾向を見る用途にします。

### 本番で最低限入れるもの

私が最低限と考えるのは次の5つです。

- 検索クエリにテナントとロールの条件を必ず含める仕組みと、その単体テスト
- 他テナント混入を検知する統合テスト（本番と同じAPI経路）
- 参照元をメタデータから組み立てる実装
- 評価データで決めた拒否しきい値と、その見直しルール
- 検索結果のID、スコア、拒否の有無を残すログ

ログは、不具合の再現と、拒否率の変化を追うために使います。ただしログに本文や個人情報をそのまま残すと、別のリスクになります。保存範囲は契約や社内規程に合わせて決めてください。

### よくある落とし穴

- テストデータが単純すぎて、他テナントが候補に上がらず素通りする
- 権限フィルタを取得後に適用し、件数不足や漏れが起きる
- 拒否しきい値をモデル変更後に再評価しない
- キャッシュがテナントをまたいで共有される
- 拒否時にも参照元を返してしまう

特にキャッシュは見落としがちです。回答や埋め込みのキャッシュキーには、テナントとロールを含めてください。これも「他テナントの回答が返らない」テストを1本書けば守れます。

## まとめ

- RAGは生成の見た目に騙されやすく、検索段の権限と参照元をテストで固定すべきである
- 観点1〜4は、LLMをスタブにすれば決定的でCIに載せやすい
- 拒否のしきい値は、評価用データで「誤って答える」件数を見て決める
- 品質の劣化は、評価用データセットのリコールで検知する
- 最初の1本は、他テナント混入のテストから書くのがよい

---

私は「AIチャットボット・社内文書検索（RAG）」をお仕事としてお受けしています。権限・参照元・拒否判定を自動テストで固定する考え方は、社内文書検索を安全に運用するRAG構築にそのまま当てはまります。
→ [AIチャットボット・社内文書検索（RAG）について](https://shanaiai.com/services/ai-chatbot/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
