---
title: 在庫同期で二重減算を防ぐ：MySQLの冪等キーと条件付きUPDATEの実装
tags:
  - MySQL
  - Python
  - ec
  - API
  - 冪等性
private: false
updated_at: '2026-12-13T09:00:18+09:00'
id: bacd84d80f4ee6ff2f1f
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
複数の販売チャネルの在庫を同期するとき、再試行のせいで同じ更新が二重に適用され、在庫が余計に減る事故が起きえます。この記事では、MySQLの一意キーと条件付きUPDATEで、二重適用を防ぐ最小構成を示します。

私はかつて、中堅EC事業者向けの商品・在庫統合システムでバックエンドを担当しました。そこでは在庫同期API、定期実行バッチ、更新履歴、エラー通知、再試行処理を実装し、更新の競合や重複を防ぐ仕組みにしました。以下のコードは、その考え方を一般化した例です。実案件のコードではありません。

## 前提

- MySQL 8系（InnoDB）
- Python 3 と、DB-API準拠のドライバ（PyMySQLなど）
- 在庫の増減を「差分」で受け取る
- 外部から届く更新に、チャネルごとに一意なリクエストIDがある

## 問題：再試行すると二重に減る

通信がタイムアウトしたとき、送信側は「届いたかどうか」を知れません。再試行すれば、受信側には同じ更新が2回届くかもしれません。

在庫を「読んで、計算して、書く」で更新していると、さらに同時更新でも値が食い違います。対策は次の2つです。

- 同じリクエストIDは1回しか適用しない（冪等性）
- 在庫の更新は、DB側の条件で守る

## 手順1：テーブル

```sql:schema.sql
CREATE TABLE products (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  internal_sku VARCHAR(64) NOT NULL UNIQUE,
  stock INT NOT NULL DEFAULT 0
) ENGINE=InnoDB;

CREATE TABLE stock_history (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  product_id BIGINT UNSIGNED NOT NULL,
  channel VARCHAR(32) NOT NULL,
  request_id VARCHAR(64) NOT NULL,
  delta INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_request (channel, request_id)
) ENGINE=InnoDB;
```

`uq_request` が要です。同じチャネルの同じリクエストIDは、2行目を挿入できません。

## 手順2：履歴INSERTと在庫UPDATEを1トランザクションにする

```python:apply_stock.py
import pymysql

def apply_stock(conn, product_id, channel, request_id, delta):
    """True: 適用した / False: 適用済みまたは在庫不足"""
    try:
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO stock_history "
                "(product_id, channel, request_id, delta) "
                "VALUES (%s, %s, %s, %s)",
                (product_id, channel, request_id, delta),
            )
            cur.execute(
                "UPDATE products SET stock = stock + %s "
                "WHERE id = %s AND stock + %s >= 0",
                (delta, product_id, delta),
            )
            if cur.rowcount != 1:
                conn.rollback()
                return False
        conn.commit()
        return True
    except pymysql.err.IntegrityError:
        conn.rollback()
        return False
```

各部分の役割は次のとおりです。

- 先に履歴をINSERTする。重複なら IntegrityError になり、在庫には触れない。
- UPDATEの `stock + %s >= 0` で、在庫のマイナスをDB側で拒否する。
- UPDATEが0行なら、履歴ごとロールバックする。履歴だけ残る状態を作らない。
- UPDATEは `stock = stock + 差分` の形なので、読み直しの競合が起きない。

注意点として、IntegrityError は重複以外の制約違反でも発生します。本番では、エラー番号1062（重複）だけを「適用済み」と扱い、外部キー違反などは別に通知するのがよいと私は考えます。

## 動作確認

同じ引数で2回呼び、結果を見ます。

```python:check.py
r1 = apply_stock(conn, 1, "siteA", "req-001", -1)
r2 = apply_stock(conn, 1, "siteA", "req-001", -1)
print(r1, r2)  # True False
```

あわせて、在庫が1減っただけで、履歴が1行だけなのも確認します。在庫0の商品に -1 を送り、Falseが返ることも試します。

## 落とし穴

- リクエストIDを毎回採番し直すと、冪等にならない。再試行時は最初のIDを使い回す。
- 外部がIDを持たない場合は、内容のハッシュなどで代用できる。ただし、同じ内容の正当な更新が2回来る場合に注意が必要である。
- 履歴は増え続ける。保持期間を決めて、古い行を消す運用を考えておく。
- 在庫不足でFalseになった更新を黙って捨てると、ずれに気づけない。通知に回す。

## まとめ

二重適用の防止は、アプリ側の注意ではなく、一意キーと条件付きUPDATEというDBの制約に任せます。私なら、同期の再試行を入れる前に、この2点を先に入れます。再試行は、冪等になって初めて安全に使えるからです。
