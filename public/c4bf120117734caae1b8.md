---
title: PostgreSQLトリガーでステータス遷移の不正更新を防ぎ履歴も自動記録する
tags:
  - PostgreSQL
  - SQL
  - Node.js
  - データべース設計
private: false
updated_at: '2026-12-18T09:00:16+09:00'
id: c4bf120117734caae1b8
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
配送や受注のようなステータス管理で、アプリ側だけで遷移を検証していると、バッチや手動SQLからの更新で不正な状態が入り込みます。この記事では、遷移ルールと履歴記録をPostgreSQLのトリガーに寄せて、どの経路から更新しても守られるようにする方法を書きます。

## 前提

- PostgreSQL 11以上（`EXECUTE FUNCTION` を使う）
- 例のテーブル名や状態名は説明用の仮のもの
- 呼び出し側の例は Node.js の `pg`

私は配送・運行管理システムの案件でPostgreSQLを使いました。ただし以下の設計はその案件の定義ではなく、同じ課題なら私ならこうする、という一般的な例です。

## 何が問題か

アプリ側に遷移表を持つ方式は、APIだけが入り口なら十分です。しかし現実には次の経路が出てきます。

- 運用担当者が障害対応でSQLを直接流す
- 別チームのバッチが同じテーブルを更新する
- 後から追加したAPIが検証を呼び忘れる

私ならルールの本体をDBに置きます。アプリ側の検証は、わかりやすいエラーを返すための手前のチェックと位置づけます。

## 手順1：遷移表をテーブルにする

```sql:schema.sql
CREATE TABLE deliveries (
  id         BIGSERIAL PRIMARY KEY,
  status     TEXT NOT NULL DEFAULT 'unassigned',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE status_transitions (
  from_status TEXT NOT NULL,
  to_status   TEXT NOT NULL,
  PRIMARY KEY (from_status, to_status)
);

INSERT INTO status_transitions VALUES
  ('unassigned', 'assigned'),
  ('unassigned', 'cancelled'),
  ('assigned',   'in_transit'),
  ('assigned',   'unassigned'),
  ('in_transit', 'delivered'),
  ('in_transit', 'returned'),
  ('returned',   'assigned');

CREATE TABLE delivery_events (
  id          BIGSERIAL PRIMARY KEY,
  delivery_id BIGINT NOT NULL REFERENCES deliveries(id),
  from_status TEXT NOT NULL,
  to_status   TEXT NOT NULL,
  actor       TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

遷移表をデータにすると、ルール変更は `INSERT` と `DELETE` で済みます。関数の再作成は要りません。終端状態は、from側に行がない状態として表せます。

## 手順2：検証と履歴のトリガーを作る

```sql:triggers.sql
CREATE FUNCTION check_status_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT EXISTS (
       SELECT 1 FROM status_transitions
       WHERE from_status = OLD.status AND to_status = NEW.status
     ) THEN
    RAISE EXCEPTION 'invalid transition: % -> %', OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_check_status
BEFORE UPDATE OF status ON deliveries
FOR EACH ROW EXECUTE FUNCTION check_status_transition();

CREATE FUNCTION log_status_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO delivery_events (delivery_id, from_status, to_status, actor)
    VALUES (NEW.id, OLD.status, NEW.status,
            COALESCE(current_setting('app.actor', true), 'unknown'));
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_log_status
AFTER UPDATE OF status ON deliveries
FOR EACH ROW EXECUTE FUNCTION log_status_event();
```

各部分の役割は次のとおりです。

- 前者は不正な遷移を例外にして、更新を丸ごと失敗させる
- `ERRCODE = '23514'` は check_violation であり、アプリ側で拾いやすい
- 後者は更新と同じトランザクション内で履歴を書くため、履歴だけ欠けることがない
- `current_setting('app.actor', true)` は、設定がなくても例外にならず NULL を返す

### 操作者を渡す

トリガーからはアプリのユーザーが見えません。そこでトランザクション内で `set_config` を使います。第3引数を `true` にすると、そのトランザクションの間だけ有効になります。

```js:updateStatus.js
import pg from "pg";

const pool = new pg.Pool(); // 接続情報は環境変数で渡す

export async function updateStatus(id, toStatus, actor) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.actor', $1, true)", [actor]);
    await client.query(
      "UPDATE deliveries SET status = $1, updated_at = now() WHERE id = $2",
      [toStatus, id]
    );
    await client.query("COMMIT");
    return { ok: true };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if (e.code === "23514") {
      return { ok: false, reason: "invalid_transition" };
    }
    throw e;
  } finally {
    client.release();
  }
}
```

`e.code` が `23514` のときだけ業務エラーとして返し、それ以外は再スローします。HTTP層ではこれを409に対応させるのが自然です。

## 動作確認

psqlで次を試します。

```sql
INSERT INTO deliveries DEFAULT VALUES;

BEGIN;
SELECT set_config('app.actor', 'tester', true);
UPDATE deliveries SET status = 'assigned' WHERE id = 1;
COMMIT;

UPDATE deliveries SET status = 'delivered' WHERE id = 1;
SELECT * FROM delivery_events;
```

期待する結果は次のとおりです。

- 1回目の更新は成功し、履歴に `unassigned → assigned` が1行入る
- 2回目は `assigned → delivered` が表にないので `invalid transition` で失敗する
- 2回目の履歴は増えない

## 落とし穴

- 同時更新の競合は、このトリガーだけでは防げない。更新前に `SELECT ... FOR UPDATE` で行をロックする方法が一般的
- `status` 以外の列だけの更新では発火しない。`UPDATE OF status` で意図的に絞っているため
- 管理者が遷移を飛ばしたい場面は必ず出る。例外用の遷移を表に足し、理由の記録を必須にする運用が考えられる
- 履歴テーブルには、アプリ用ロールに `INSERT` と `SELECT` だけを与える。改ざんされにくくなる
- 大量の一括更新では行ごとにトリガーが走る。移行作業の前に件数と所要時間を測っておく

## まとめ

遷移ルールを表に、検証と履歴をトリガーにすると、どの経路の更新でも同じルールが効きます。アプリ側の検証は親切なエラーのために残し、最終的な守りはDBに置く。私ならこの方針にします。
