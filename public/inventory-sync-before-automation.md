---
title: 在庫の二重引当と売り越しをPostgreSQLの一意制約と条件付きUPDATEで防ぐ
tags:
  - PostgreSQL
  - Python
  - ec
  - 冪等性
private: false
updated_at: '2026-12-09T09:00:17+09:00'
id: 906f0bf212814c3c33e5
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
複数の販売チャネルから届く注文を在庫に反映するとき、同じ注文の再送と、最後の1点の同時購入が問題になります。この記事では、PostgreSQLの一意制約と条件付きUPDATEだけで、二重引当と売り越しを防ぐ最小の実装を示します。

## 背景

私は過去に、中堅EC事業者向けの商品・在庫統合システムでバックエンドを担当しました。課題は、販売サイトごとに商品コードや在庫データの形式が違うことでした。そこでは更新の競合や重複を防ぐ仕組みを実装しています。

ただし、その実装の細部をここで再現するわけではありません。以下は、同種の問題に私ならこう書く、という一般的な設計例です。

## 前提環境

- PostgreSQL 14以降
- Python 3.11以降
- psycopg 3（`psycopg[binary]`）

## 方針

ロジックはアプリ側の「確認してから更新」にしません。確認と更新の間に別の処理が割り込むからです。次の2点をDBに任せます。

- 注文の重複は、主キーの一意制約で検出する
- 売り越しは、`WHERE qty >= 引当数` を付けた単一のUPDATEで防ぐ

[PostgreSQL公式ドキュメント](https://www.postgresql.org/docs/current/sql-insert.html)によると、`ON CONFLICT DO NOTHING` は競合した行の挿入を単に避ける動作です。この性質を重複検出に使います。

## スキーマ

```sql:schema.sql
CREATE TABLE stock (
  sku text PRIMARY KEY,
  qty integer NOT NULL CHECK (qty >= 0)
);

CREATE TABLE order_events (
  channel  text NOT NULL,
  order_id text NOT NULL,
  sku      text NOT NULL,
  qty      integer NOT NULL CHECK (qty > 0),
  status   text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel, order_id, sku)
);
```

`stock.qty` のCHECK制約は最後の防波堤です。アプリにバグがあっても、在庫が負の値になる更新は失敗します。`order_events` は履歴も兼ねます。注文番号はチャネルごとに重なる可能性があるため、主キーにチャネルを含めます。

## 引当処理

```python:reserve.py
import psycopg


def apply_order(conn: psycopg.Connection, channel: str,
                order_id: str, sku: str, qty: int) -> str:
    # 1つのトランザクションで、履歴の挿入と在庫更新をまとめる
    with conn.transaction():
        cur = conn.execute(
            """
            INSERT INTO order_events (channel, order_id, sku, qty, status)
            VALUES (%s, %s, %s, %s, 'applied')
            ON CONFLICT (channel, order_id, sku) DO NOTHING
            RETURNING 1
            """,
            (channel, order_id, sku, qty),
        )
        if cur.fetchone() is None:
            return "duplicate"  # 処理済みの再送

        cur = conn.execute(
            """
            UPDATE stock SET qty = qty - %s
            WHERE sku = %s AND qty >= %s
            RETURNING qty
            """,
            (qty, sku, qty),
        )
        if cur.fetchone() is None:
            conn.execute(
                """
                UPDATE order_events SET status = 'rejected'
                WHERE channel = %s AND order_id = %s AND sku = %s
                """,
                (channel, order_id, sku),
            )
            return "rejected"  # 在庫不足
    return "applied"
```

ポイントは3つです。

- INSERTが0行なら処理済みの再送である。在庫には触れない
- UPDATEは行ロックを取るため、同じSKUへの更新は順番に処理される
- 在庫不足は例外にせず、`rejected` として履歴に残す。業務側が後から対応を判断できる

## 動作確認

在庫1個に対して、別チャネルから同時に2件、さらに同じ注文の再送を流します。

```python:check.py
import psycopg
from concurrent.futures import ThreadPoolExecutor
from reserve import apply_order

DSN = "postgresql://user:pass@localhost/testdb"  # 検証用のダミー


def run(args):
    with psycopg.connect(DSN) as conn:
        return apply_order(conn, *args)


jobs = [
    ("siteA", "1001", "A-001", 1),
    ("siteB", "9001", "A-001", 1),
    ("siteA", "1001", "A-001", 1),  # 再送
]
with ThreadPoolExecutor(3) as ex:
    print(sorted(ex.map(run, jobs)))
```

事前に `stock` へ `('A-001', 1)` を入れておきます。期待する結果は、`applied` が1件です。残りは `duplicate` か `rejected` になり、`stock.qty` は0のままです。実行の順番で内訳は変わりますが、`applied` が2件になることはありません。

## 落とし穴

- 同じ注文を2回以上INSERTする経路が別にあると、重複検出が効かない。入口は1つにする
- 注文に複数SKUが含まれる場合、SKU順にロックを取らないとデッドロックが起こりうる。私なら処理前にSKUを並べ替える
- 注文キャンセルは逆方向の加算が必要である。`status` を `cancelled` にして、同じ形で冪等にする
- 表示在庫への反映は別の話である。外部サイトへの送信はトランザクションの外に置き、再試行できる形にする

## まとめ

- 重複は一意制約、売り越しは条件付きUPDATEで、DBに判定させる
- 履歴テーブルを冪等性のキーと監査ログで兼用する
- 本番では、CHECK制約を必ず残す。アプリの判定が破れても、最後にDBが止めてくれるからである
