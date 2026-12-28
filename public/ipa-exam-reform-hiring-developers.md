---
title: 資格名の新旧混在でスキル検索が壊れない正規化マスタをPythonで作る
tags:
  - Python
  - データ設計
  - 正規化
  - 情報処理技術者試験
private: false
updated_at: '2026-12-28T09:00:16+09:00'
id: 79e758f5060a7a032135
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
経済産業省が2026年12月22日に、情報処理技術者試験の新しい試験区分体系を公表しました。人材DBや応募管理を作っている人は、資格名の表記ゆれに加えて「新旧の名称が混在する」状況にも備える必要があります。この記事では、資格名を正規化して新旧を別IDで安全に扱うPythonの最小実装を紹介します。

## 前提とねらい

公表内容は[経済産業省の発表](https://www.meti.go.jp/press/2026/12/20261222001.html)が一次情報です。報道では、[Yahoo!ニュース(ビジネス+IT)](https://news.yahoo.co.jp/articles/a08f9bdd4eb8077f87c18e666efe468c33ee498e)が、現行の応用情報技術者試験と高度試験は2026年度で終わり、高度情報技術試験などは2027年秋以降になると伝えています。細部は必ず原文で確認してください。

システム側の問題は単純です。資格名を文字列のまま保存して完全一致で検索すると、次の事故が起きます。

- 「応用情報」「応用情報技術者」「AP」で別人扱いになる
- 新名称が増えたとき、検索条件が静かに0件になる
- 新旧を同一視するコードを入れると、実際の優劣判断を誤る

私なら、名称の揺れは吸収し、新旧の同等性は機械に決めさせない設計にします。

環境はPython 3.11以降を想定します。標準ライブラリのみで動きます。

## 設計方針

- 資格は内部IDで持ち、表示名と別名(alias)を分ける
- 新旧は別IDにし、後継関係は参考情報として持つだけにする
- 未知の名称は捨てずに「要確認」として返す

## 実装

```python:certs.py
import unicodedata
from dataclasses import dataclass


@dataclass(frozen=True)
class Cert:
    id: str
    name: str
    aliases: tuple[str, ...]
    related_new: tuple[str, ...] = ()  # 参考情報。同等を意味しない


MASTER = [
    Cert("jp_ap", "応用情報技術者試験",
         ("応用情報", "応用情報技術者", "AP")),
    Cert("jp_sc", "情報処理安全確保支援士試験",
         ("支援士", "登録セキスペ", "情報処理安全確保支援士")),
    Cert("jp_adv_sys", "高度情報技術システム試験",
         ("高度システム",)),
    Cert("jp_adv_dataai", "高度情報技術データ・AI試験",
         ("高度データAI",)),
    Cert("jp_adv_mgmt", "高度情報技術マネジメント試験",
         ("高度マネジメント",)),
]


def norm(s: str) -> str:
    s = unicodedata.normalize("NFKC", s)
    for ch in (" ", "\u3000", "・", "-", "「", "」"):
        s = s.replace(ch, "")
    return s.casefold()


INDEX = {}
for c in MASTER:
    for key in (c.name, *c.aliases):
        k = norm(key)
        assert INDEX.get(k, c.id) == c.id, f"alias衝突: {key}"
        INDEX[k] = c.id


def resolve(text: str):
    """(cert_id or None, 要確認フラグ) を返す"""
    cid = INDEX.get(norm(text))
    return (cid, False) if cid else (None, True)


if __name__ == "__main__":
    assert resolve("応用情報")[0] == "jp_ap"
    assert resolve("ＡＰ")[0] == "jp_ap"
    assert resolve("高度情報技術 システム試験")[0] == "jp_adv_sys"
    assert resolve("未知の資格") == (None, True)
    print("ok")
```

### 各部分の役割

- `norm`は全角半角をNFKCで揃え、空白や中点を除いて小文字化する。「ＡＰ」と「ap」が同じキーになる
- `INDEX`の構築時に`assert`でalias衝突を検出する。別の資格が同じ別名を持つと起動時に落ちる
- `resolve`は未知の名称で例外を出さず、要確認フラグを返す。入力フォームやCSV取り込みでそのままレビュー待ちに回せる
- `related_new`は後継の目印としてだけ使う。検索の自動拡張には使わない

## 動作確認

```bash
python certs.py
```

`ok`と出れば成功です。新しい試験名が公表されたら、MASTERに行を足して同じスクリプトを回します。衝突があれば`alias衝突`で止まります。

## 落とし穴

- 部分一致にしない。「AP」が他の語に含まれて誤判定するため
- 新旧を同一IDにまとめない。合格時点の事実が後から読めなくなるため
- 取得日や合格年の列を別に持つ。名称が変わっても、いつ取得したかは変わらない事実である
- 解説記事だけを根拠に経過措置をロジック化しない。免除などの扱いは、経産省とIPAの原文で確認するべきである

## 本番での運用

私なら、別名の追加をコードではなくレビュー付きのデータ変更として扱います。未知の名称の件数を毎週ログで見て、増えたらMASTERを更新する運用にします。検索側は「ID一致」を基本にし、「同等の知識を示せる人」のような条件は人が判断する欄に分けます。

## まとめ

- 資格名は文字列ではなく内部IDで持つ
- 別名はNFKC正規化で吸収し、衝突は起動時に検出する
- 新旧は別IDにし、同等性の判断は人に残す
- 未知の名称は捨てず、要確認として返す
