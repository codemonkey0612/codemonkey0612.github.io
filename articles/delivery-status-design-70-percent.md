---
title: 電話と管理表をやめて配送状況の確認を約70%短縮した案件から考える、最初に決めたい状態管理の設計
emoji: 🚚
type: tech
topics:
  - postgresql
  - react
  - nodejs
  - api
  - googlemaps
published: true
published_at: 2026-12-25 09:00
---

配送状況の確認時間を約70%短縮した物流案件を、設計の観点から振り返ります。結論は、画面や地図より先に「状態の定義と更新の責任」を決めると、分散した情報は一つにまとまりやすい、というものです。電話や管理表で状況が散らばっている業務システムを、これから作る・直すエンジニア向けの内容です。

## 最初の状況：電話と複数の管理表に分散した配送情報

私が担当したのは、中堅物流会社向けの配送・運行管理システム開発です。期間は2018年4月から2019年2月、体制は6名（PM1・エンジニア3・物流業務担当2）でした。私の役割はフルスタックエンジニアで、画面・API・DB設計、配送情報管理、地図連携、テストを担当しました。

課題は、配送状況が電話や複数の管理表に分散していたことです。管理者が最新の状況をつかむまでに時間がかかっていました。

この種の問題で見落としやすい点があります。時間がかかる原因は、情報が「ない」ことより「どれが最新か分からない」ことにある場合が多いのです。電話で聞いた内容と管理表の記載が食い違えば、確認作業が増えます。ここで効くのは画面の見た目ではなく、状態を一箇所に持つ設計です。

## 実装したこと：一覧・担当者別検索・地図表示・ステータス更新・履歴

実装した機能は次の五つです。

- 配送状況の一覧
- 担当者別検索
- 地図表示
- ステータス更新
- 配送履歴

技術スタックは React、Node.js、Express、PostgreSQL、REST API、Google Maps API です。

以降のコードは、同じ問題に直面したときの設計例として、私なら書く形を示すものです。実際の案件のコードやテーブル定義ではありません。

### 状態は「現在値」と「履歴」を分けて持つ

私なら、現在の状態を持つテーブルと、変更の履歴を追記するテーブルを分けます。一覧と検索は現在値だけを見ればよく、履歴は経緯の確認用になるからです。

```sql:schema.sql
CREATE TYPE delivery_status AS ENUM
  ('assigned', 'picked_up', 'in_transit', 'delivered', 'problem');

CREATE TABLE deliveries (
  id           BIGSERIAL PRIMARY KEY,
  driver_id    BIGINT NOT NULL,
  status       delivery_status NOT NULL DEFAULT 'assigned',
  lat          DOUBLE PRECISION,
  lng          DOUBLE PRECISION,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_deliveries_driver ON deliveries (driver_id, status);

CREATE TABLE delivery_events (
  id           BIGSERIAL PRIMARY KEY,
  delivery_id  BIGINT NOT NULL REFERENCES deliveries(id),
  from_status  delivery_status,
  to_status    delivery_status NOT NULL,
  note         TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

status を ENUM にして取りうる値を固定しています。担当者別検索のために driver_id と status の複合インデックスを張っています。

### ステータス更新は一つのAPIに集約する

更新経路が複数あると、また分散します。私なら更新を一つのエンドポイントに集め、現在値の更新と履歴の追記を同一トランザクションで行います。

```javascript:routes/deliveries.js
const express = require('express');
const { Pool } = require('pg');
const pool = new Pool(); // 接続情報は環境変数から読み込む
const router = express.Router();

const ALLOWED = {
  assigned: ['picked_up', 'problem'],
  picked_up: ['in_transit', 'problem'],
  in_transit: ['delivered', 'problem'],
  problem: ['assigned', 'in_transit'],
  delivered: [],
};

router.patch('/deliveries/:id/status', express.json(), async (req, res) => {
  const { to, note } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query(
      'SELECT status FROM deliveries WHERE id = $1 FOR UPDATE',
      [req.params.id]
    );
    if (cur.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).end();
    }
    const from = cur.rows[0].status;
    if (!ALLOWED[from] || !ALLOWED[from].includes(to)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `${from} -> ${to} は不可` });
    }
    await client.query(
      'UPDATE deliveries SET status = $1, updated_at = now() WHERE id = $2',
      [to, req.params.id]
    );
    await client.query(
      `INSERT INTO delivery_events (delivery_id, from_status, to_status, note)
       VALUES ($1, $2, $3, $4)`,
      [req.params.id, from, to, note ?? null]
    );
    await client.query('COMMIT');
    res.json({ id: req.params.id, status: to });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).end();
  } finally {
    client.release();
  }
});

module.exports = router;
```

ポイントは三つあります。

- ALLOWED で許可する遷移を表にし、不正な遷移は 409 で拒否する
- FOR UPDATE で行をロックし、同時更新による履歴の食い違いを防ぐ
- 現在値と履歴を同一トランザクションで書き、片方だけ更新される状態を作らない

### 担当者別検索と一覧

一覧と担当者別検索は同じクエリの条件違いにすると、画面ごとの数字のずれが起きません。

```javascript:routes/list.js
router.get('/deliveries', async (req, res) => {
  const { driverId, status } = req.query;
  const { rows } = await pool.query(
    `SELECT id, driver_id, status, lat, lng, updated_at
       FROM deliveries
      WHERE ($1::bigint IS NULL OR driver_id = $1)
        AND ($2::delivery_status IS NULL OR status = $2)
      ORDER BY updated_at DESC`,
    [driverId ?? null, status ?? null]
  );
  res.json(rows);
});
```

## API連携で更新と共有を効率化した構成

案件では、API連携によって情報の更新と共有を効率化しました。連携先や具体的な方式の詳細は、ここでは触れません。

一般的な構成としては、更新を受け付ける REST API を中心に置き、一覧・地図・履歴の各画面がすべて同じ API を読む形を私は勧めます。React 側は一覧の結果を地図のマーカーにもそのまま使えます。

地図表示で守りたいのは、座標の有無を許容することです。位置が未取得の配送は、一覧には出して地図には出さない扱いにします。

```javascript:MapView.jsx
function toMarkers(deliveries) {
  return deliveries
    .filter((d) => d.lat != null && d.lng != null)
    .map((d) => ({
      id: d.id,
      position: { lat: d.lat, lng: d.lng },
      title: `${d.driver_id}: ${d.status}`,
    }));
}
```

この関数で、一覧と地図が同じデータ源から作られます。マーカーの描画は Google Maps API 側の仕様に従います。料金や利用条件は変わりうるため、導入時に公式ドキュメントで確認してください。

## 結果：配送状況の確認時間を約70%短縮

結果として、配送状況の確認にかかる時間を約70%短縮しました。数字の根拠となる測定方法の詳細は、ここでは書きません。

## 同じ問題に直面したら最初にやること

私なら、コードを書く前に次の順で決めます。

- 状態の一覧を、現場の言葉で確定する
- 状態ごとに、誰がいつ更新するかを決める
- 許可する遷移を表にする
- 現在値の置き場所を一つに決める
- 履歴を残す単位を決める

たとえば、電話確認が多い運送業務を想定します。「配送中」という言葉が、集荷後すぐを指す人と、出発後を指す人に分かれているとします。この場合、まず「集荷済」と「配送中」を分けて定義します。そのうえで、集荷済への更新は倉庫担当、配送中への更新はドライバー、と責任を割り当てます。ここが曖昧なまま画面を作ると、管理表の代わりに画面が誰も信用しない表になります。

### 避けたい落とし穴

- 状態を自由記述にする。検索も集計もできなくなる
- 更新経路を複数残す。電話と管理表が並存し、どれが最新か再び分からなくなる
- 履歴を上書きで消す。問題発生時に経緯を追えない
- 位置情報を必須にする。取得できない現場で更新自体が止まる

## まとめ

分散した状況を一つにまとめる鍵は、機能の数より状態の定義と更新経路の一本化です。この案件では、一覧・担当者別検索・地図表示・ステータス更新・履歴を API で結び、確認時間を約70%短縮しました。同じ課題に向き合うときは、まず状態、責任、遷移、履歴の四つを決めることをお勧めします。

---

私は「Web・業務システム／アプリ開発」をお仕事としてお受けしています。状態管理の設計から一覧・地図・履歴を備えた業務システムまで、この記事のテーマに沿って対応できます。
→ [Web・業務システム／アプリ開発について](https://shanaiai.com/services/system/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
