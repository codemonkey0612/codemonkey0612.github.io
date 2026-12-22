---
title: 録画の動画変換ワーカーが二重実行・放置されない設計：MySQLのSKIP LOCKEDで作る
tags:
  - MySQL
  - Node.js
  - ffmpeg
  - 設計
private: false
updated_at: '2026-12-22T09:00:14+09:00'
id: 7d8394b36f7130a7868f
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
配信録画をFFmpegで変換する処理は、ワーカーを2台に増やした途端に二重変換が起きやすくなります。落ちたワーカーの案件が「変換中」のまま残る問題も出ます。この記事では、MySQLの`SKIP LOCKED`でジョブを安全に取り出し、放置ジョブを回収する最小構成を示します。

## 背景

私は教育・研修事業者向けのライブ配信基盤で、動画処理（FFmpeg）を含むフルスタックの開発を担当しました。この記事の内容はその案件の実装ではありません。録画変換を複数ワーカーで回すときに、私ならこう組むという一般的な設計です。

キューを別に立てるほどではない規模なら、すでにあるMySQLのテーブルをジョブキューとして使うのが手軽です。私なら最初の一歩としてこれを選びます。

## 前提

- MySQL 8.0以上（`SKIP LOCKED`が使えるもの）
- Node.js 20以上、`mysql2`（Promise API）
- サーバーにFFmpegが入っていること

`SKIP LOCKED`は、行ロックを待たずに、ロック中の行を結果から除く指定です。仕様は[MySQL 8.0 Reference Manual: Locking Reads](https://dev.mysql.com/doc/refman/8.0/en/innodb-locking-reads.html)にあります。

## テーブル設計

状態に加えて、試行回数とロック時刻を持たせます。これが回収処理の判断材料になります。

```sql:schema.sql
CREATE TABLE recordings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  room_id VARCHAR(64) NOT NULL,
  source_key VARCHAR(255) NOT NULL,
  output_key VARCHAR(255) NULL,
  status ENUM('uploaded','converting','ready','failed')
    NOT NULL DEFAULT 'uploaded',
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  locked_at DATETIME NULL,
  last_error VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_status_id (status, id)
);
```

`(status, id)`のインデックスで、未処理の先頭行をすぐ引けます。

## ワーカーの実装

流れは3段階です。

1. 短いトランザクションで1件を確保し、`converting`にする
2. トランザクションの外でFFmpegを実行する
3. 結果に応じて`ready`か`failed`、または再試行に戻す

変換中ずっとトランザクションを開いたままにしないことが重要です。長いロックは接続を占有し、別の障害につながります。

```javascript:worker.js
import mysql from "mysql2/promise";
import { spawn } from "node:child_process";

const MAX_ATTEMPTS = 3;
const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});

async function claim() {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query(
      `SELECT id, source_key FROM recordings
       WHERE status = 'uploaded'
       ORDER BY id LIMIT 1
       FOR UPDATE SKIP LOCKED`
    );
    if (rows.length === 0) {
      await conn.commit();
      return null;
    }
    await conn.query(
      `UPDATE recordings
       SET status = 'converting', locked_at = NOW(),
           attempts = attempts + 1
       WHERE id = ?`,
      [rows[0].id]
    );
    await conn.commit();
    return rows[0];
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

function convert(input, output) {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", [
      "-y", "-i", input,
      "-c:v", "libx264", "-crf", "23",
      "-c:a", "aac", "-b:a", "128k",
      "-movflags", "+faststart", output,
    ]);
    let err = "";
    p.stderr.on("data", (d) => { err = (err + d).slice(-400); });
    p.on("error", reject);
    p.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(err || `exit ${code}`))
    );
  });
}

async function finish(job, error) {
  if (!error) {
    await pool.query(
      `UPDATE recordings SET status='ready', output_key=?, locked_at=NULL
       WHERE id=?`,
      [`${job.source_key}.mp4`, job.id]
    );
    return;
  }
  await pool.query(
    `UPDATE recordings SET status='uploaded', locked_at=NULL, last_error=?
     WHERE id=?`,
    [String(error.message).slice(0, 500), job.id]
  );
}

async function loop() {
  for (;;) {
    const job = await claim();
    if (!job) {
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    try {
      // 実際はS3から取得した一時ファイルのパスを渡す想定
      await convert(`/tmp/${job.id}.src`, `/tmp/${job.id}.mp4`);
      await finish(job, null);
    } catch (e) {
      await finish(job, e);
    }
  }
}

loop();
```

`finish`の失敗時は、いったん`uploaded`に戻します。次の回収処理で、試行回数が上限なら`failed`へ送ります。

## 放置ジョブの回収

ワーカーがプロセスごと落ちると、`converting`のまま残ります。定期実行で拾い直します。

```sql:reaper.sql
-- 30分以上 converting のままのものを戻す
UPDATE recordings
SET status = 'uploaded', locked_at = NULL
WHERE status = 'converting'
  AND locked_at < NOW() - INTERVAL 30 MINUTE
  AND attempts < 3;

-- 試行上限に達したものは failed にする
UPDATE recordings
SET status = 'failed'
WHERE status IN ('converting', 'uploaded')
  AND attempts >= 3
  AND (locked_at IS NULL OR locked_at < NOW() - INTERVAL 30 MINUTE);
```

30分は例です。最長の録画の変換時間より十分長く取らないと、正常な変換を横取りします。

## 動作確認

ワーカーを2プロセス起動し、未処理の行を20件ほど入れます。次のSQLで確認します。

```sql
SELECT status, COUNT(*) FROM recordings GROUP BY status;
SELECT id, attempts FROM recordings WHERE attempts > 1;
```

正常なら、全件が`ready`になり、`attempts`は1のままです。次に変換中のワーカーを`kill -9`で止めます。しばらくして回収SQLを流すと、その行が`uploaded`に戻り、もう一方が処理します。

## 落とし穴

- 回収の閾値が短すぎると、実行中のジョブを二重に走らせる。
- 変換を2回走らせても壊れないよう、出力先のキーは`source_key`から決まる決定的なキーにして上書き可能にする。
- `failed`の行は誰も見ないと残り続ける。私なら件数を監視して通知する。
- `FOR UPDATE SKIP LOCKED`は、ロック中の行を飛ばした結果を返す。厳密な順序保証が必要な用途には向かない。
- 秘密情報はコードに書かず、環境変数で渡す。

## まとめ

録画変換のようなジョブは、短いトランザクションで確保して外で実行し、放置は回収する形にすると安定します。私なら小規模ならMySQLのテーブルで始め、負荷が増えたら専用のキューへ移します。先に状態遷移を決めておけば、その移行も楽になります。
