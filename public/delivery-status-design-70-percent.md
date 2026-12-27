---
title: 配送ステータスの二重送信と順序逆転をPostgreSQLで防ぐ冪等な更新API設計
tags:
  - PostgreSQL
  - Node.js
  - Express
  - API設計
  - 冪等性
private: false
updated_at: '2026-12-25T09:00:14+09:00'
id: 90cc2c20db45c24cacc2
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
配送ドライバーのスマホから送られるステータス更新は、電波が悪いと再送されたり、古い更新が後から届いたりします。この記事では、event_id と発生時刻を使って、二重送信と順序逆転で現在値が壊れないAPIを PostgreSQL と Express で作ります。

## 背景

私は2018年4月から2019年2月まで、中堅物流会社向けの配送・運行管理システム開発に、フルスタックエンジニアとして携わりました。スタックは React、Node.js、Express、PostgreSQL、Google Maps API などです。結果として、配送状況の確認にかかる時間を約70%短縮しました。

この記事のコードは、その案件のものではありません。同じ種類のシステムを今作るなら、私ならこう書くという設計例です。

## 解きたい問題

モバイル回線からの更新には、次の二つの性質があります。

- クライアントは応答が返らないと同じ更新を再送する
- 圏外で溜めた更新が、後から届く新しい更新を追い越して、または追い越されて届く

たとえば、ドライバーが「配送中」を送信したあと応答が返らず、再送したとします。サーバー側で履歴が二重に残れば、一覧は正しくても経緯がおかしくなります。さらに、圏外で溜めた「集荷済」が「配送中」より後に届けば、現在値が逆戻りします。

## 方針

方針は三つです。

- クライアントが更新ごとに UUID の event_id を生成し、サーバーは同じ ID を一度しか処理しない
- 更新にはクライアント側の発生時刻 occurred_at を付ける
- 現在値は、発生時刻が現在値より新しいときだけ更新し、古い更新は履歴にだけ残す

前提は PostgreSQL と、Node.js の pg パッケージです。バージョン固有の機能は使っていません。

## スキーマ

```sql:schema.sql
CREATE TYPE delivery_status AS ENUM
  ('assigned', 'picked_up', 'in_transit', 'delivered', 'problem');

CREATE TABLE deliveries (
  id         BIGSERIAL PRIMARY KEY,
  driver_id  BIGINT NOT NULL,
  status     delivery_status NOT NULL DEFAULT 'assigned',
  status_at  TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE delivery_events (
  id          BIGSERIAL PRIMARY KEY,
  event_id    UUID NOT NULL UNIQUE,
  delivery_id BIGINT NOT NULL REFERENCES deliveries(id),
  to_status   delivery_status NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied     BOOLEAN NOT NULL
);
```

ポイントは二つあります。event_id の UNIQUE 制約が、二重処理を防ぐ最後の砦になります。status_at は現在値の発生時刻で、初期値を -infinity にして最初の更新が必ず通るようにしています。

## 更新API

```javascript:routes/events.js
const express = require('express');
const { Pool } = require('pg');
const pool = new Pool(); // 接続情報は環境変数から読む
const router = express.Router();

const UUID = /^[0-9a-f-]{36}$/i;

router.post('/deliveries/:id/events', express.json(), async (req, res) => {
  const { eventId, to, occurredAt } = req.body;
  const at = new Date(occurredAt);
  if (!UUID.test(eventId) || Number.isNaN(at.getTime())) {
    return res.status(400).json({ error: 'invalid body' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query(
      'SELECT status, status_at FROM deliveries WHERE id = $1 FOR UPDATE',
      [req.params.id]
    );
    if (cur.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).end();
    }
    const isNewer = at > cur.rows[0].status_at;
    const ins = await client.query(
      `INSERT INTO delivery_events
         (event_id, delivery_id, to_status, occurred_at, applied)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING id`,
      [eventId, req.params.id, to, at, isNewer]
    );
    const duplicate = ins.rowCount === 0;
    if (!duplicate && isNewer) {
      await client.query(
        `UPDATE deliveries
            SET status = $1, status_at = $2, updated_at = now()
          WHERE id = $3`,
        [to, at, req.params.id]
      );
    }
    await client.query('COMMIT');
    res.status(200).json({ duplicate, applied: !duplicate && isNewer });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).end();
  } finally {
    client.release();
  }
});

module.exports = router;
```

### 何をしているか

- 行を FOR UPDATE でロックし、同じ配送への並行リクエストを直列化する
- 履歴の INSERT で ON CONFLICT DO NOTHING を使い、重複なら何も書かない
- 重複でも 200 を返し、クライアントが再送をやめられるようにする
- 発生時刻が現在値より古い更新は applied を false にして履歴だけに残す

重複に 409 を返す設計もありますが、私なら 200 にします。再送側から見て「すでに届いている」は成功と同じだからです。

## 動作確認

同じ event_id で二回送ります。

```bash
BODY='{"eventId":"11111111-1111-4111-8111-111111111111","to":"in_transit","occurredAt":"2026-12-23T01:00:00Z"}'
for i in 1 2; do
  curl -s -X POST localhost:3000/deliveries/1/events \
    -H 'Content-Type: application/json' -d "$BODY"; echo
done
```

一回目は duplicate が false、二回目は true になります。次に、より古い occurredAt で別の event_id を送ると、applied が false で返ります。

```sql
SELECT event_id, to_status, occurred_at, applied
  FROM delivery_events WHERE delivery_id = 1 ORDER BY occurred_at;
SELECT status, status_at FROM deliveries WHERE id = 1;
```

履歴は二件、現在値は新しいほうの状態のままであれば成功です。

## 落とし穴

- 端末の時計がずれていると順序判定が狂う。私なら端末時刻に加えてサーバー受信時刻も保存し、差が大きい更新を調べられるようにする
- 同一時刻の更新は後勝ちにならない。同時刻が起こりうるなら、連番を端末側で付けて比較する
- 遷移表による検証と併用すると、遅れて届いた正当な更新が弾かれる。検証は現在値ではなく、発生時刻順に並べた履歴に対して行う設計も検討する
- event_id をサーバーで採番すると意味がない。再送時に同じ ID になるよう、必ずクライアントで生成する

## まとめ

再送と順序逆転は、モバイル回線が絡む業務システムでは例外ではなく日常です。event_id の UNIQUE 制約、発生時刻による比較、行ロックの三つで、現在値と履歴の整合を保てます。履歴に applied を持たせておけば、後から「なぜこの状態になったか」を追えるのも利点です。
