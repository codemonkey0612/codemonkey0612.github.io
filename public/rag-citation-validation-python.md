---
title: RAGの引用抜粋を原文の文字位置に戻す：NFKC正規化でずれる位置をPythonで補正
tags:
  - Python
  - rag
  - LLM
  - 生成AI
  - pytest
private: false
updated_at: '2026-12-16T09:00:17+09:00'
id: 9f8fe78ee806512b2bc1
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
RAGの回答に付けた引用を、元文書のハイライト位置まで正確に戻す実装を紹介します。LLMが返した抜粋の照合でNFKC正規化と空白除去を使うと、一致判定はできても元の文字位置が分からなくなります。この問題を、文字ごとの位置マップで解決します。

## 何に困ったか

引用の抜粋が本当にチャンク内にあるかは、正規化して部分一致で確かめるのが定番です。全角半角や改行の揺れで誤検出しないためです。

ただ、UIで「根拠はここです」と原文をハイライトしたくなると壁に当たります。正規化後の文字列の位置は、原文の位置と一致しません。空白を消し、全角を半角にし、互換文字を展開するからです。

位置を後から推測するのはやめて、正規化の時点で「正規化後の1文字が原文の何文字目か」を持たせます。

## 前提

- Python 3.10以上（標準ライブラリのみ）
- テストにpytestを使う
- 抜粋は、LLMに原文のまま書き写させる前提である

## 実装：位置マップつきの正規化

```python:locate.py
import unicodedata
from dataclasses import dataclass


@dataclass(frozen=True)
class Span:
    start: int      # 原文での開始位置（含む）
    end: int        # 原文での終了位置（含まない）
    ambiguous: bool  # 同じ抜粋が複数箇所に出てくるか


def normalize_with_map(text: str) -> tuple[str, list[int]]:
    """NFKC正規化と空白除去を行い、各文字の原文位置を返す。"""
    chars: list[str] = []
    index: list[int] = []
    for i, ch in enumerate(text):
        for c in unicodedata.normalize("NFKC", ch):
            if c.isspace():
                continue
            chars.append(c)
            index.append(i)
    return "".join(chars), index


def locate(quote: str, body: str) -> Span | None:
    nq, _ = normalize_with_map(quote)
    nb, index = normalize_with_map(body)
    if not nq:
        return None
    pos = nb.find(nq)
    if pos == -1:
        return None
    ambiguous = nb.find(nq, pos + 1) != -1
    start = index[pos]
    end = index[pos + len(nq) - 1] + 1
    return Span(start, end, ambiguous)
```

ポイントは3つです。

- `normalize_with_map` は1文字ずつ正規化する。1文字が複数文字に展開されても、全部が同じ原文位置を指す
- 空白は出力に入れないので、改行をまたいだ抜粋も一致する
- 終了位置は、最後の1文字の原文位置に1を足す。展開文字の途中で切れても、原文の1文字単位で切り出せる

注意点として、文字ごとの正規化は文字列全体の正規化と結果が違う場合があります。たとえば結合文字の濁点は、全体なら直前の文字と合成されますが、文字ごとでは合成されません。そのため、抜粋と本文の両方に必ず同じ関数を通します。ただし同じ関数を通しても、濁点の合成済みと結合文字の違いは吸収できません。必要なら、結合文字を直前の文字と合成する処理を足します。

## 動作確認

```python:test_locate.py
from locate import locate

BODY = "有給休暇は 入社6か月後に\n10日付与されます。有給休暇は繰り越せます。"


def test_span_maps_back_to_original():
    span = locate("入社６か月後に10日", BODY)
    assert span is not None
    assert BODY[span.start:span.end] == "入社6か月後に\n10日"
    assert not span.ambiguous


def test_not_found():
    assert locate("20日付与されます", BODY) is None


def test_ambiguous():
    span = locate("有給休暇は", BODY)
    assert span is not None and span.ambiguous
```

`pytest` で3件が通れば完了です。1件目では、抜粋が全角の「６」で書かれ、原文には改行が入っています。それでも原文の該当範囲がそのまま切り出せます。

## 本番で私ならこうします

位置の取得は、引用検証の関数に組み込みます。`quote_not_found` と同じ場所で `locate` を呼び、`None` なら検証失敗にします。IDの照合と抜粋の照合を、1回の走査にまとめられます。

`ambiguous` が真のときの扱いは、方針を決めておく必要があります。私なら、最初の一致を採用しつつ、ログに `ambiguous` を残します。短すぎる抜粋が多いなら、プロンプトで最低文字数を指定します。

位置は、チャンクの先頭からの相対位置で保存します。文書全体の位置にしたいときは、チャンクの開始オフセットを足します。再分割で位置が変わるため、チャンクの版も一緒に保存しておくのが安全です。

## 落とし穴

- 原文側の前処理を、取り込み時と表示時で変えない。表示用に整形した本文とは、位置が合わなくなる
- 抜粋が極端に短いと、偶然の一致が増える。最低文字数で足切りする
- 位置の一致は、回答が抜粋から導けることの証明ではない。内容の評価は別に必要である
- 表記ゆれの吸収はNFKCまでにとどめる。ひらがなとカタカナの同一視などは、誤一致の原因になる

## まとめ

- 照合用の正規化では、文字ごとに原文位置のマップを持たせる
- 抜粋と本文は同じ関数で正規化し、一致判定を一貫させる
- 位置が取れると、検証と根拠のハイライトを同じ処理で実現できる
- 複数一致と短い抜粋は、ログと最低文字数で管理する
