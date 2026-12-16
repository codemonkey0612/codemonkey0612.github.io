---
title: 配送状況の確認時間を約70%短縮した案件から考える、ステータス更新APIで先に決めたい4つのこと
emoji: 🚚
type: tech
topics:
  - nodejs
  - react
  - postgresql
  - api
  - design
published: true
published_at: 2026-12-18 09:00
---

配送状況の確認時間を約70%短縮した案件では、画面や地図より先に、ステータスの定義と更新経路の設計が効いたと考えています。この記事では、その案件の事実と、そこから導く一般論を分けて書きます。配送・運行管理に限らず、現場の進捗を管理システムに集約したいエンジニアに向けた内容です。更新APIの実装例も載せます。

## 最初の状態：配送状況が電話と複数の管理表に分散していた

対象は、中堅物流会社向けの配送・運行管理システム開発です（2018年4月〜2019年2月）。体制は6名で、PM1名、エンジニア3名、物流業務担当2名でした。私はフルスタックエンジニアとして、画面・API・DB設計、配送情報管理、地図連携、テストを担当しました。

課題は、配送状況が電話や複数の管理表に分散していたことです。管理者が最新の状況をつかむまでに時間がかかっていました。

この状態で起きやすいのは、情報の鮮度が分からなくなることです。一般に、管理表が複数あると「どれが正か」を人が判断することになります。確認の手間の多くは、この判断と問い合わせの電話に使われがちです。

## やったこと：一覧・担当者別検索・地図表示・ステータス更新・履歴

実装した機能は次の5つです。

- 配送状況の一覧
- 担当者別検索
- 地図表示
- ステータス更新
- 配送履歴

技術スタックは React、Node.js、Express、PostgreSQL、REST API、Google Maps API です。API連携で、情報の更新と共有を効率化しました。

ここから先は、案件の事実ではなく、同じ課題に向き合うなら何を決めるかという私の考えです。5つの機能のうち、先に固めるべきは「ステータス更新」と「履歴」だと考えます。一覧も地図も検索も、結局は同じステータスデータの見せ方にすぎないからです。

## 判断1：ステータスの種類と遷移を先に揃える

ステータスの名前が現場ごとにばらばらだと、集約しても一覧が読めません。画面を作る前に、種類と遷移を表にして業務担当者と合意します。私ならこれを最初にやります。

たとえば、次のような状態を考えます。これは説明用の仮の例で、案件の実際の定義ではありません。

- 未割当（unassigned）
- 割当済（assigned）
- 配送中（in_transit）
- 配達完了（delivered）
- 持ち戻り（returned）
- 中止（cancelled）

決めるのは名前だけではありません。次の4点も合わせて決めます。

- どの状態からどの状態へ進めるか
- 戻してよい遷移はあるか
- 終端状態はどれか（たとえば delivered と cancelled）
- 誰がその遷移を行えるか

### 遷移表をコードにする

遷移表は文書だけでなく、コードのデータとして持ちます。仕様書と実装がずれるのを防げます。

```js:transitions.js
// たとえばの遷移表。実際の業務に合わせて業務担当者と決める。
export const TRANSITIONS = {
  unassigned: ["assigned", "cancelled"],
  assigned: ["in_transit", "unassigned", "cancelled"],
  in_transit: ["delivered", "returned"],
  returned: ["assigned", "cancelled"],
  delivered: [],
  cancelled: [],
};

export function canTransition(from, to) {
  return (TRANSITIONS[from] ?? []).includes(to);
}
```

`TRANSITIONS` は「現在の状態」をキー、「進める先」を配列にしたものです。終端状態は空配列です。`canTransition` は未知の状態でも例外を出さず false を返します。

DB側にも `CHECK` 制約で状態の種類を縛っておくと、アプリを経由しない書き込みでも不正な値を弾けます。

## 判断2：更新をAPIに一本化し、履歴を必ず残す

管理表が散らばる根本原因は、更新の入り口が複数あることです。電話で聞いた内容を各自が自分の表に書けば、ずれは必ず生まれます。

そこで、更新はステータス更新APIだけを通す方針をおすすめします。画面も、将来できるかもしれないドライバー向けアプリも、同じAPIを呼びます。検証と履歴の記録を1か所に置けるのが利点です。

### テーブル設計の例

以下は PostgreSQL での最小構成の例です。案件のDB定義そのものではなく、考え方を示すための例です。

```sql:schema.sql
CREATE TABLE deliveries (
  id          BIGSERIAL PRIMARY KEY,
  status      TEXT NOT NULL DEFAULT 'unassigned'
              CHECK (status IN ('unassigned','assigned','in_transit',
                                'delivered','returned','cancelled')),
  assignee_id BIGINT,
  lat         DOUBLE PRECISION,
  lng         DOUBLE PRECISION,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE delivery_events (
  id          BIGSERIAL PRIMARY KEY,
  delivery_id BIGINT NOT NULL REFERENCES deliveries(id),
  from_status TEXT NOT NULL,
  to_status   TEXT NOT NULL,
  actor       TEXT NOT NULL,
  note        TEXT,
  request_id  TEXT NOT NULL UNIQUE,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON delivery_events (delivery_id, occurred_at);
CREATE INDEX ON deliveries (assignee_id, status);
```

ポイントは3つです。

履歴は追記のみで、更新も削除もしません。

`request_id` の一意制約で、再送された同じ要求を二重に記録しません。

担当者別検索を想定し、`assignee_id` と `status` に索引を張ります。

### 更新APIの実装例

Express と `pg` を使った例です。ESM 形式で書いています。

```js:server.js
import express from "express";
import pg from "pg";
import { canTransition } from "./transitions.js";

const pool = new pg.Pool(); // 接続情報は環境変数で渡す
const app = express();
app.use(express.json());

app.post("/deliveries/:id/status", async (req, res) => {
  const id = Number(req.params.id);
  const { toStatus, requestId, note } = req.body ?? {};
  // 実際は認証ミドルウェアが設定したユーザーを使う
  const actor = req.get("x-user-id");

  if (!Number.isInteger(id) || !toStatus || !requestId || !actor) {
    return res.status(400).json({ error: "invalid_request" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const cur = await client.query(
      "SELECT status FROM deliveries WHERE id = $1 FOR UPDATE",
      [id]
    );
    if (cur.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "not_found" });
    }

    const dup = await client.query(
      "SELECT 1 FROM delivery_events WHERE request_id = $1",
      [requestId]
    );
    if (dup.rowCount > 0) {
      await client.query("ROLLBACK");
      return res.status(200).json({ status: cur.rows[0].status, duplicate: true });
    }

    const fromStatus = cur.rows[0].status;
    if (!canTransition(fromStatus, toStatus)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "invalid_transition", fromStatus, toStatus });
    }

    await client.query(
      "UPDATE deliveries SET status = $1, updated_at = now() WHERE id = $2",
      [toStatus, id]
    );
    await client.query(
      `INSERT INTO delivery_events
         (delivery_id, from_status, to_status, actor, note, request_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, fromStatus, toStatus, actor, note ?? null, requestId]
    );

    await client.query("COMMIT");
    return res.status(200).json({ status: toStatus });
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error(rollbackError);
    }
    console.error(e);
    return res.status(500).json({ error: "internal_error" });
  } finally {
    client.release();
  }
});

app.listen(3000);
```

各部分の役割は次のとおりです。

`FOR UPDATE` で対象行をロックし、同時更新による遷移の食い違いを防ぎます。

ロック後に `request_id` の重複を先に調べます。通信の再送で同じ要求が来ても、遷移エラーにならず同じ結果を返せます。

遷移の検証に失敗したら 409 を返します。

ステータス更新と履歴の追加は、1つのトランザクションに入れます。履歴だけ欠ける事態を避けるためです。

通常は、ロールバック済みの経路から `catch` に来ることはありません。ただし早期 return 前の `ROLLBACK` 自体が失敗することもあります。そのため `catch` 内にも `ROLLBACK` を残しています。ここが失敗しても500を返せるよう、`try` で囲んでいます。

### 地図表示と一覧はこの上に載せる

一覧は `deliveries` の検索、履歴は `delivery_events` の取得で作れます。地図は、位置情報を持つ配送先を Google Maps API のマーカーで描く形になります。

ここで大事なのは、画面側に状態判定のロジックを持たせないことです。色分けやフィルタの条件も、APIが返す状態名だけを見て決めます。

## 結果：配送状況の確認時間を約70%短縮

この案件の結果は、配送状況の確認にかかる時間を約70%短縮できたことです。

一覧、担当者別検索、地図表示、履歴を1つのシステムに集めています。こうした集約によって、電話や複数の管理表を突き合わせる作業は減らせると考えます。この数字は案件全体の成果です。ステータス設計単体の効果として切り出した数字ではありません。

## 同じ課題に直面したら最初にやること

ここからは一般論です。私なら次の順で進めます。

1. 現場の管理表と電話の内容から、使われている状態の呼び名を洗い出す
2. 呼び名を統一し、状態と遷移の表を業務担当者と合意する
3. 誰がどの遷移を行えるかを決める
4. 更新の入り口をAPI1つに絞ると決め、既存の管理表は参照専用に切り替える計画を立てる
5. 履歴テーブルを先に設計する
6. その後で、一覧、検索、地図の順に画面を作る

### 先に決めたい4つのこと

タイトルの4つは次のように整理できます。

- ステータスの種類
- 状態の遷移ルール
- 更新の入り口（APIへの一本化）
- 履歴の持ち方

### 落とし穴

状態を増やしすぎると、現場が使い分けられず「その他」が増えます。最初は少なく始めるほうが安全です。

遷移を厳しくしすぎると、現場の例外対応で入力されなくなります。修正用の遷移は、理由を必須にして用意しておくと現実的です。

履歴を更新可能にすると、後から経緯が追えなくなります。訂正も新しいイベントとして追記します。

再送対策がないと、電波の悪い環境などで二重登録が起きます。要求ごとの識別子をおすすめします。

管理表を残したまま運用すると、更新の入り口が再び複数になります。切り替え時期は業務担当者と決めます。

## まとめ

約70%の短縮は、情報を1か所に集めたことが大きかったと考えています。ただし、この数字は案件全体の成果です。集約を成り立たせる土台は、状態の定義と、更新をAPIに一本化して履歴を残す設計だと私は考えます。画面を作り始める前に、この4つを決めることをおすすめします。

---

私は「Web・業務システム／アプリ開発」をお仕事としてお受けしています。配送状況のように現場で散らばった情報を、ステータス設計と更新APIから整理して一覧・地図・履歴に集約する開発もご相談いただけます。
→ [Web・業務システム／アプリ開発について](https://shanaiai.com/services/system/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
