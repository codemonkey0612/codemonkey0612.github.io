---
title: RAGの「分からない」判定しきい値を、検索スコアの分布から決めるPython実装
tags:
  - Python
  - RAG
  - 生成AI
  - LLM
  - pgvector
private: false
ignorePublish: true
zenn: off-zenn/rag-chunking-eval-comparison.md
status: failed
---

<!-- autopilot: not posted to Qiita, these checks still failed:
- textlint (line 113): 箇条書き: "である"調 でなければなりません
=> "である"調 であるべき箇所に、次の "ですます"調 の箇所があります: "です。"
Total:
である  : 0
ですます: 2

- textlint (line 113): 箇条書き: "である"調 でなければなりません
=> "である"調 であるべき箇所に、次の "ですます"調 の箇所があります: "ます"
Total:
である  : 0
ですます: 2

-->

RAGで「情報が足りないときは回答を控える」仕組みを入れると、必ず出てくるのが類似度しきい値の問題です。0.75や0.8といった数字を勘で置くと、答えられる質問まで断るか、答えのない質問に作り話をするかのどちらかに寄ります。この記事では、評価用の質問から得た上位1件のスコアを使い、しきい値を根拠つきで選ぶ小さなスクリプトを示します。

## 前提と考え方

- Python 3.10以上で、標準ライブラリのみで動く
- 検索側は、質問ごとに上位1件のチャンクと類似度スコアを返せるものとする
- スコアの種類（コサイン類似度、リランカーの出力など）は問わない

スコアの絶対値は、埋め込みモデルや正規化の方法で変わります。他の案件の0.8を持ち込んでも意味がありません。自分のデータで分布を見て決めます。

しきい値 t で「スコアが t 以上なら回答、未満なら控える」とすると、失敗は3種類に分かれます。

- 過剰な拒否：答えられる質問を控えた
- 誤った回答：答えられる質問で、上位1件が正解の根拠ではないのに回答した
- 作り話：答えのない質問に回答した

この3つを重み付きで足し、コストが最小になる t を探します。重みは運用で決めます。たとえば社内の規程問い合わせなら、誤答のほうが拒否より危ないので重くします。

## 入力データを作る

評価用の質問ごとに、検索の上位1件のスコアと、それが正解かどうかを1行にまとめます。正解の判定は、文書IDと根拠テキストの一致など、分割方法に依存しない形にしておくと再利用しやすいです。

```jsonl:scores.jsonl
{"id": "q001", "answerable": true, "score": 0.83, "top_hit": true}
{"id": "q002", "answerable": true, "score": 0.61, "top_hit": true}
{"id": "q003", "answerable": true, "score": 0.58, "top_hit": false}
{"id": "q004", "answerable": false, "score": 0.55, "top_hit": false}
{"id": "q005", "answerable": false, "score": 0.42, "top_hit": false}
```

`answerable: false` の質問がないと、作り話の率が測れません。必ず混ぜてください。

## しきい値を掃引するコード

```python:calibrate.py
import json
from dataclasses import dataclass


@dataclass(frozen=True)
class Row:
    id: str
    answerable: bool
    score: float
    top_hit: bool


def load(path: str) -> list[Row]:
    with open(path, encoding="utf-8") as f:
        return [Row(**json.loads(line)) for line in f if line.strip()]


def rates(rows: list[Row], t: float) -> dict:
    ans = [r for r in rows if r.answerable]
    unans = [r for r in rows if not r.answerable]
    over = sum(1 for r in ans if r.score < t)
    wrong = sum(1 for r in ans if r.score >= t and not r.top_hit)
    fabricated = sum(1 for r in unans if r.score >= t)
    return {
        "t": t,
        "over_abstain": over / max(len(ans), 1),
        "wrong_answer": wrong / max(len(ans), 1),
        "fabricated": fabricated / max(len(unans), 1),
    }


def sweep(rows, w_over=1.0, w_wrong=3.0, w_fab=3.0,
          max_over=0.2):
    # 観測されたスコア自体を候補にする。最大値より上も1つ足す
    cands = sorted({r.score for r in rows})
    cands.append(cands[-1] + 1e-6)
    best = None
    for t in cands:
        m = rates(rows, t)
        if m["over_abstain"] > max_over:
            continue
        cost = (w_over * m["over_abstain"]
                + w_wrong * m["wrong_answer"]
                + w_fab * m["fabricated"])
        if best is None or cost < best[0]:
            best = (cost, m)
    return best


if __name__ == "__main__":
    rows = load("scores.jsonl")
    result = sweep(rows)
    if result is None:
        print("制約を満たすしきい値がありません。検索側を見直してください")
    else:
        cost, m = result
        print(f"threshold={m['t']:.3f} cost={cost:.3f}")
        print(m)
```

### 各部分の役割

- `rates` は、あるしきい値での3種類の失敗率を計算する
- `sweep` は、観測されたスコアを候補にして全部試す。連続値を細かく刻むより、データに根拠がある点だけを見るほうが説明しやすい
- `max_over` は拒否率の上限です。コード例の0.2は説明のために置いた仮の値で、調査に基づく数字ではありません。コスト最小化だけだと全部拒否する解が選ばれることがあるため、制約で防ぎます

## 動作確認

上のサンプルを `scores.jsonl` として保存して実行します。

```bash
python calibrate.py
```

サンプルでは、0.58と0.55の間に境目が出るはずです。結果を鵜呑みにせず、次の2点を確認します。

- しきい値の前後で、どの質問が拒否・回答に変わったかを目で見る
- 重みを変えて、しきい値がどれだけ動くかを見る

重みを少し変えただけで大きく動くなら、スコアの分布が重なっていて、しきい値だけでは解けない状態です。

## 落とし穴

### 質問数が少ない

50件程度だと、1問で数ポイント動きます。しきい値は「この値が正解」ではなく「この範囲に収めるとよい」という幅で見るのが現実的です。私なら、最小コストの値だけでなく、コストが近い範囲も一緒に出力します。

### 評価データへの過適合

同じ質問セットでしきい値を決めて、同じセットで品質を報告すると、数字が良く見えます。質問を分けるか、運用で集まった新しい質問で再測定してください。

### 設定を変えたら再計算が必要

埋め込みモデル、チャンク分割、検索のパラメータを変えるとスコア分布が変わります。しきい値は設定と一緒に管理し、変更のたびに再計算するのが安全です。

### 文書種別で分布が違う

規程とマニュアルでスコアの出方が違うことは普通にあります。種別ごとに分けて集計し、分布が大きく違うなら種別別のしきい値も検討します。

## 本番での運用

本番では、私なら次のようにします。

- しきい値を設定ファイルに出し、コードに直書きしない
- 拒否した質問をログに残し、後で評価セットに足す
- 拒否時は「見つかりませんでした」と伝えるだけでなく、近い文書を候補として見せる

拒否は精度の問題であると同時に、利用者への見せ方の問題でもあります。候補を出せば、拒否の悪影響を和らげられると考えられます。

## まとめ

- 類似度しきい値は、過剰な拒否・誤った回答・作り話の3種類の失敗で評価する
- 観測スコアを候補に掃引し、拒否率の上限つきでコスト最小の値を選ぶ
- 重みと上限は運用の事情で決め、結果は幅で見る
- 設定を変えたら再計算し、拒否ログを評価セットに戻す
