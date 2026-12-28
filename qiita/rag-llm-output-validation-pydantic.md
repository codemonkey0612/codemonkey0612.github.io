---
title: RAGの「実在する参照元ID」でも誤答は防げない：引用文の原文照合で裏付けを検証する
tags:
  - Python
  - RAG
  - LLM
  - 生成AI
  - Pydantic
private: false
ignorePublish: true
zenn: off-zenn/rag-llm-output-validation-pydantic.md
published_at: 2026-12-30 09:00
---

RAGで参照元IDの実在を確認しても、その文書が回答を支えている保証はありません。この記事では、LLMに「根拠の原文」を引用させ、検索チャンクと文字列照合して裏付けを機械的に確かめる方法を示します。標準ライブラリだけで動くPythonコードです。

## 何が問題か

参照元IDの検証は、存在しないIDの捏造を弾くものです。しかしIDが実在していても、次の問題は残ります。

- 実在するチャンクを挙げたが、回答の内容はそこに書かれていない
- 数字や期間が、原文と少しずれている
- 検索で上位に来ただけの文書を、根拠として付けている

私はRAGの案件で、参照元の表示と、情報が足りないときに回答を控える仕組みを実装してきました。そこで感じるのは、参照元を画面に出すほど「その参照元は本当に根拠か」が問われるということです。意味的な裏付けの完全な自動判定は難しいため、私なら最初の防御として、安価な原文照合を入れます。

## 方針：IDではなく引用文を返させる

LLMには、回答とあわせて「根拠にした原文の抜き出し」を返させます。アプリ側は、その抜き出しが指定チャンクに本当に含まれるかを検査します。

- LLMが要約や言い換えをした引用は、照合に失敗する
- 実在しない文を創作した引用も、失敗する
- 検査は文字列比較だけなので、速くて追加コストがほぼない

ただし限界もあります。原文に含まれる文を引いていても、回答の解釈が誤っている場合は検出できません。この照合は「裏付けがあるかの最低条件」と考えてください。

## 実装：正規化してから部分一致を見る

そのまま比較すると、全角半角、空白、改行の違いで誤検出します。そこでNFKC正規化と空白除去をかけてから比較します。

```python:quote_check.py
import re
import unicodedata
from dataclasses import dataclass


def normalize(text: str) -> str:
    t = unicodedata.normalize("NFKC", text)  # 全角数字・英字を半角に
    t = re.sub(r"\s+", "", t)                 # 空白・改行を除去
    return t.casefold()


@dataclass(frozen=True)
class Quote:
    chunk_id: str
    text: str


def verify_quotes(
    quotes: list[Quote],
    chunks: dict[str, str],
    min_len: int = 8,
) -> list[tuple[str, str]]:
    """問題のある引用を (chunk_id, 理由) で返す。空なら合格。"""
    problems: list[tuple[str, str]] = []
    for q in quotes:
        src = chunks.get(q.chunk_id)
        if src is None:
            problems.append((q.chunk_id, "unknown_chunk"))
            continue
        nq = normalize(q.text)
        if len(nq) < min_len:
            problems.append((q.chunk_id, "too_short"))
        elif nq not in normalize(src):
            problems.append((q.chunk_id, "not_in_chunk"))
    return problems
```

各部分の役割は次のとおりです。

- `normalize`：表記ゆれを吸収する。日本語は空白で単語が区切られないため、空白は全部消す
- `unknown_chunk`：検索結果に無いチャンクを指している
- `too_short`：短すぎる引用は、どの文書にも偶然含まれるので無効にする
- `not_in_chunk`：正規化後の部分一致に失敗した。言い換えや創作の疑い

`min_len` は日本語と英語で適切な値が違います。私ならまず8文字程度から始め、評価用の質問で誤検出と見逃しを見て調整します。

## 動作を確認する

簡単な例で、5つのケースを試します。たとえば、返品規定のチャンクが次の1つだけだとします。

```python:demo.py
from quote_check import Quote, verify_quotes

chunks = {"c1": "返品は 購入後30日以内に、未開封の場合に限り受け付けます。"}

# 原文どおり → []
print(verify_quotes([Quote("c1", "購入後30日以内に、未開封の場合に限り")], chunks))
# 数字を変えた → not_in_chunk
print(verify_quotes([Quote("c1", "購入後60日以内")], chunks))
# 短すぎる → too_short
print(verify_quotes([Quote("c1", "返品")], chunks))
# 存在しないID → unknown_chunk
print(verify_quotes([Quote("c9", "abcdefghij")], chunks))
# 全角数字の表記ゆれ → []
print(verify_quotes([Quote("c1", "購入後３０日以内に、未開封")], chunks))
```

このコードを追うと、`[]`、`not_in_chunk`、`too_short`、`unknown_chunk`、`[]` の順になります。数字を60日に変えた引用が落ちる点が、IDだけの検証との違いです。

## 本番での使い方

照合に失敗したときの扱いは、私なら次のようにします。

- 失敗理由を添えて1回だけ再生成させる
- 再試行でも失敗したら、回答を出さずに「根拠が確認できない」と返す
- 失敗理由の件数をログに残し、プロンプトやモデルを変えるたびに比較する
- ログには引用文の全文を残さず、理由とチャンクIDにとどめる

検証は回答の生成後にしかできません。ストリーミングで文を先に見せる設計だと、検証前の文がユーザーに届いてしまいます。検証を重視するなら、完了後にまとめて返す方が安全です。

## 落とし穴

- 引用を「原文のまま、改変せず」と指示しないと、言い換えが増えて失敗率が上がる
- PDFから抽出したテキストは、改行や罫線の混入で原文と一致しないことがある。照合前の抽出品質も確認する
- 引用が長すぎると失敗しやすい。1〜2文に絞るよう指示する
- 照合に通っても、回答の解釈が正しいとは限らない。評価用データでの人手確認は残す
- 空白を全部消すため、英単語の境界が曖昧になる。厳密さが必要なら、言語別に正規化を分ける

## まとめ

- 参照元IDの実在確認だけでは、裏付けは確かめられない
- LLMに根拠の原文を引用させ、検索チャンクと正規化後に部分一致で照合する
- 短い引用は偶然一致するので、最小長を設ける
- 失敗は再試行1回、それでもだめなら回答を控える
- 意味の裏付けまでは見られないため、評価用データでの確認と併用する
