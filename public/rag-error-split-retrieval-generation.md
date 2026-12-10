---
title: 'RAGの検索劣化を許容幅つきでpytestとCIで検出する:Recall@kとMRRの回帰テスト'
tags:
  - Python
  - pytest
  - rag
  - 生成AI
  - LLM
private: false
updated_at: '2026-12-10T09:00:15+09:00'
id: 52dcda0dc42ad939764c
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
RAGの検索側を変更するたびに、Recall@kとMRRをpytestで自動判定し、検索精度の劣化に気づけるようにします。この記事のコードを使えば、分割サイズや埋め込みモデルを変えたPRで悪化が許容幅を超えたとき、CIで失敗させられます(必須チェックに設定した場合)。ただし、評価セットの質や大きさ次第で、許容幅内の劣化は見逃されます。

## 解決したい問題

RAGの検索側は、チャンクサイズ、埋め込みモデル、フィルタ条件などを少し変えるだけで挙動が変わります。生成まで通した評価は時間もAPI費用もかかります。そのため、変更のたびには回しにくいのが実情です。

私はRAG文書解析システムとマルチテナントSaaSの開発で、評価用データセットを使った品質検証に取り組みました。この記事の内容は、その経験を踏まえた「私ならこうします」という設計です。個別案件の数値や手順は扱いません。

方針は、LLMを呼ばずに検索だけを評価し、通常のユニットテストとして回すことです。

## 前提

- Python 3.10以上、pytest
- 検索関数 `retrieve(question) -> list[str]` を自前で持っていること(戻り値は順位順の親文書ID)
- 評価セットは JSONL で管理

評価セットの1行は次の形にします。`gold` が空の行は、答えのない質問なので検索評価から除外します。

```json:eval.jsonl
{"qid": "q001", "question": "経費精算の締め日はいつですか", "gold": ["policy_expense_v3"]}
{"qid": "q002", "question": "出張の宿泊費の上限は", "gold": ["policy_travel_v2", "faq_travel"]}
{"qid": "q003", "question": "社員の誕生日の祝い金は", "gold": []}
```

## 手順1:指標を関数にする

使う指標は2つです。

- Recall@k:正解文書のうち、上位 `k` 件に入った割合
- MRR:最初に当たった正解文書の順位の逆数

チャンク単位で検索すると、同じ文書が上位を占めます。先に文書IDへ畳んで重複を除かないと、`k` の意味がずれます。

```python:metrics.py
def dedupe(doc_ids: list[str]) -> list[str]:
    """順位を保ったまま重複する文書IDを除く。"""
    seen: set[str] = set()
    out: list[str] = []
    for d in doc_ids:
        if d not in seen:
            seen.add(d)
            out.append(d)
    return out


def recall_at_k(retrieved: list[str], gold: list[str], k: int) -> float:
    top = set(dedupe(retrieved)[:k])
    return len(top & set(gold)) / len(gold)


def reciprocal_rank(retrieved: list[str], gold: list[str], k: int) -> float:
    for rank, d in enumerate(dedupe(retrieved)[:k], start=1):
        if d in gold:
            return 1.0 / rank
    return 0.0
```

`gold` が空だと0除算になります。呼び出し側で除外します。

## 手順2:基準値ファイルと比較するテスト

しきい値を固定の数字でコードに書くと、評価セットを増やすたびに直すことになります。そこで、現在の値を `baseline.json` に保存し、それより一定以上下がったら失敗にします。

```python:test_retrieval.py
import json
from pathlib import Path

import pytest

from metrics import recall_at_k, reciprocal_rank
from myrag import retrieve  # 自前の検索関数

K = 5
TOLERANCE = 0.02
HERE = Path(__file__).parent


def load_cases():
    rows = []
    for line in (HERE / "eval.jsonl").read_text(encoding="utf-8").splitlines():
        row = json.loads(line)
        if row["gold"]:  # 答えなし質問は除外
            rows.append(row)
    return rows


@pytest.fixture(scope="module")
def scores():
    recalls, rrs, per_case = [], [], {}
    for c in load_cases():
        got = retrieve(c["question"])
        r = recall_at_k(got, c["gold"], K)
        rr = reciprocal_rank(got, c["gold"], K)
        recalls.append(r)
        rrs.append(rr)
        per_case[c["qid"]] = r
    return {
        "recall": sum(recalls) / len(recalls),
        "mrr": sum(rrs) / len(rrs),
        "per_case": per_case,
    }


def test_no_regression(scores):
    base = json.loads((HERE / "baseline.json").read_text())
    assert scores["recall"] >= base["recall"] - TOLERANCE
    assert scores["mrr"] >= base["mrr"] - TOLERANCE


def test_report_misses(scores):
    misses = [q for q, r in scores["per_case"].items() if r < 1.0]
    print("recall<1.0:", misses)
```

各部分の役割は次のとおりです。

- `load_cases`:答えなし質問を除いた評価セットを読む
- `scores` fixture:検索を全問1回だけ実行し、2つのテストで結果を共有する
- `test_no_regression`:基準値からの低下が許容幅を超えたら失敗にする
- `test_report_misses`:取りこぼした `qid` を出力する(`pytest -s` で確認)

基準値は、改善を確認できたときだけ、人が意図して更新します。自動で上書きすると、劣化が基準値に混ざります。

## 動作確認

まず今の検索で値を出し、`baseline.json` に書きます。

```json:baseline.json
{"recall": 0.80, "mrr": 0.65}
```

数値は例です。実際は手元の実行結果を書いてください。次に、チャンクサイズなどを変えて `pytest -s` を実行します。検索が悪化していれば `test_no_regression` が落ち、`qid` の一覧で原因の質問を追えます。

意図的に `retrieve` が空リストを返すようにして、テストが落ちることも確認します。落ちないテストは、守りになりません。

## 落とし穴

- 検索がベクトル検索だけでも、同点の順序が実行ごとに揺れることがある。揺れるなら `TOLERANCE` を広げる前に、並び順を固定する。
- 評価セットが数十問だと、1問で平均が大きく動く。許容幅は問題数に合わせる。
- 正解文書IDが更新で変わると、テストが落ちる。劣化なのか評価セットの陳腐化なのか、`qid` で確認する。
- 権限で見える文書が変わる環境では、権限ごとに評価セットを分ける。混ぜると、権限外の文書が正解に入ってしまう。
- 本番と同じ `top_n` で動かさないと、CIの数字が本番と一致しない。

## 本番での使い方

私なら、検索の変更を含むPRだけでこのテストを必ず回します。生成まで通す評価は、夜間やリリース前に別枠で回します。検索の劣化は安く早く止め、生成の評価は高価なので頻度を落とす、という分担です。

## まとめ

- 検索評価はLLMを呼ばずに、Recall@kとMRRで測れる
- チャンクは文書IDに畳んでから上位 `k` 件を取る
- 基準値との差分で判定すれば、評価セットを育てても運用が楽
- 基準値の更新は人が行う

まずは20問ほどの評価セットと `baseline.json` から始めてみてください。
