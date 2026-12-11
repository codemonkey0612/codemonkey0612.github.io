---
title: 複数チャネルの在庫更新を約80%自動化した案件で、商品コードの食い違いを先に潰した話
emoji: 📦
type: tech
topics:
  - backend
  - mysql
  - php
  - python
  - api
published: true
published_at: 2026-12-13 09:00
---

複数の販売サイトの在庫を同期する案件では、同期APIを書き始める前に商品コードの食い違いを潰すのが先だと考えています。私なら商品マスターの統一を先に行います。私が関わった中堅EC事業者向けの案件では、商品マスター統一と在庫同期を実装し、在庫更新作業の約80%を自動化しました。この記事は、販売チャネルごとに商品コードや在庫形式が違うECの開発・運用に関わるエンジニア向けです。

## 最初の状況：サイトごとに商品コードも在庫の形式も違った

案件は2017年5月から11月までの約半年間で、中堅EC事業者向けの商品・在庫統合システム開発でした。体制は5名で、PM1名、エンジニア2名、EC運営担当2名です。私はバックエンド開発を担当し、DB設計、API連携、在庫同期、受注データ処理、エラー管理、テストを受け持ちました。技術スタックはPHP、Python、MySQL、REST API、JavaScript、Cronです。

出発点の課題は、販売サイトごとに商品コードも在庫データの形式も違うことでした。

## 手作業の更新で在庫のずれと販売機会の損失が起きるおそれ

サイトごとに人が在庫を更新する運用では、在庫のずれが起きるおそれがあります。ずれが出ると、売れる商品を売れないままにしたり、逆に在庫がないのに受注したりします。つまり販売機会の損失につながります。案件の課題もこの点でした。

## まず商品マスターを統一したい理由

同期APIを先に作る案もありえます。しかし私なら、商品マスターを先に統一します。理由は次のとおりです。

- 同期は「この商品の在庫を、あちらのこの商品へ反映する」という対応づけに依存する。対応が曖昧なままAPIを作ると、誤った商品へ在庫を反映する不具合を自動で量産する。
- 形式の変換規則は、マスターが決まらないと書けない。
- 後から更新履歴やエラー通知を載せるときも、共通の商品IDが軸になる。

### マスターの設計例

以下は考え方を示す、たとえばの設計です。実案件のスキーマそのものではありません。内部の商品IDを1つ持ち、各チャネルのコードを別テーブルで対応づけます。

```sql:schema.sql
CREATE TABLE products (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  internal_sku VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(255) NOT NULL,
  stock INT NOT NULL DEFAULT 0,
  version INT UNSIGNED NOT NULL DEFAULT 0
) ENGINE=InnoDB;

CREATE TABLE channel_codes (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  product_id BIGINT UNSIGNED NOT NULL,
  channel VARCHAR(32) NOT NULL,
  channel_code VARCHAR(128) NOT NULL,
  UNIQUE KEY uq_channel_code (channel, channel_code),
  UNIQUE KEY uq_product_channel (product_id, channel),
  FOREIGN KEY (product_id) REFERENCES products(id)
) ENGINE=InnoDB;
```

ポイントは2つのUNIQUE制約です。同じチャネルコードが複数商品に紐づくことも、1商品が同一チャネルに複数コードを持つことも、DBが拒否します。食い違いをアプリの注意ではなく制約で潰す設計です。

## 在庫同期API・定期実行バッチ・更新履歴・エラー通知・再試行を入れる

マスターが固まったら、同期の部品を載せていきます。この案件で実装したのは、在庫同期API、定期実行バッチ、更新履歴、エラー通知、再試行処理です。更新の競合や重複を防ぐ仕組みは、一般に欠かせません。以降のコードは、その考え方を示す例です。

### 競合を防ぐ更新

在庫の減算を「読んで計算して書く」で行うと、同時更新で値が食い違います。一般に、条件付きUPDATEで防げます。

```python:update_stock.py
def apply_delta(conn, product_id, delta, expected_version):
    cur = conn.cursor()
    cur.execute(
        "UPDATE products SET stock = stock + %s, version = version + 1 "
        "WHERE id = %s AND version = %s AND stock + %s >= 0",
        (delta, product_id, expected_version, delta),
    )
    conn.commit()
    return cur.rowcount == 1
```

戻り値がFalseなら、他の更新が先に入ったか在庫が負になる場合です。呼び出し側は最新状態を読み直して再試行します。

### 重複の防止と更新履歴

同じ更新が二重に届くことは、再試行があれば必ず起きます。外部の更新IDを履歴テーブルのUNIQUEキーにすると、二重適用を避けられます。履歴は誰がいつ何を変えたかの調査にも使えます。

```sql:history.sql
CREATE TABLE stock_history (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  product_id BIGINT UNSIGNED NOT NULL,
  channel VARCHAR(32) NOT NULL,
  request_id VARCHAR(64) NOT NULL,
  delta INT NOT NULL,
  status VARCHAR(16) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_request (channel, request_id)
) ENGINE=InnoDB;
```

履歴のINSERTと在庫のUPDATEは同一トランザクションに入れます。片方だけ成功する状態を作らないためです。

### 定期実行と再試行

定期実行はCronで足ります。重複起動だけは防ぎます。

```cron:crontab
*/10 * * * * flock -n /tmp/stock_sync.lock python3 /opt/sync/run.py
```

`flock -n` は、前回の処理が終わっていなければ起動をやめます。再試行は回数と間隔を決め、上限に達したらエラー通知に回します。

```python:retry.py
import time

def with_retry(fn, attempts=3, base=2):
    for i in range(attempts):
        try:
            return fn()
        except Exception as e:
            if i == attempts - 1:
                notify_error(e)
                raise
            time.sleep(base ** i)
```

`notify_error` は、メールやチャットへの通知を想定した関数です。ここでは省略しています。再試行は一時的な失敗向けです。商品コード未登録のような恒久的な失敗は、再試行せず即通知して人が直す運用にします。

## 結果：在庫更新作業の約80%を自動化

結果として、在庫更新作業の約80%を自動化し、複数チャネルの管理負担を減らしました。

## 同じ問題に直面したら最初にやること3つ

1. 全チャネルの商品コードを洗い出し、内部IDとの対応表を作る。重複や欠番もここで見つける。
2. 対応の一意性をDBの制約で担保する。運用の注意に頼らない。
3. 同期の前に、重複と競合の扱いを決める。更新IDによる冪等性と、条件付き更新である。

## 落とし穴

- マスター統一を後回しにすると、同期後に誤対応の修正が全チャネルへ波及する。
- 再試行だけ入れて冪等性がないと、在庫が二重に減る。
- 通知先が曖昧だと、エラーが誰にも見られない。担当者を決めておく。

## まとめ

同期の仕組みの精度は、商品マスターの精度を超えられません。まずコードの食い違いを潰し、その上にAPI、バッチ、履歴、通知、再試行を載せる順序をおすすめします。

---
私は「Web・業務システム／アプリ開発」をお仕事としてお受けしています。商品マスター統一と在庫同期の自動化を扱った経験があります。
→ [Web・業務システム／アプリ開発について](https://shanaiai.com/services/system/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
