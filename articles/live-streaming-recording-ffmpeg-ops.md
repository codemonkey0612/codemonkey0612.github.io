---
title: 教育事業者のライブ配信で運営作業を約50%削減した話：録画管理と動画変換を自動化した判断
emoji: 🎥
type: tech
topics:
  - webrtc
  - ffmpeg
  - aws
  - nodejs
published: true
published_at: 2026-12-22 09:00
---

教育・研修事業者向けのライブ配信プラットフォーム開発で、配信準備から参加者管理までの運営作業時間を約50%削減しました。この記事では、その案件で扱った録画管理・動画変換・参加者認証について、私が何を軸に設計したかを整理します。あわせて、同じ課題に直面した方が最初に決めるべきことを、一般論としてコードつきで示します。

## 案件の状況：配信準備から参加者管理まで人手が多かった

案件は、教育・研修事業者向けのライブ動画配信プラットフォーム開発です。期間は2020年6月から2021年1月、体制は5名（PM1名・エンジニア2名・配信担当2名）でした。

私の役割はフルスタックエンジニアです。システム設計、会員管理、配信画面、動画処理、API開発、AWS構築、テストを担当しました。スタックはReact、Node.js、WebRTC、WebSocket、FFmpeg、AWS、MySQLです。

課題は、端末や通信環境によって視聴品質がばらつく中で、安定した配信と簡単な参加手続きを両立することでした。運営側の作業は、配信の準備から参加者の管理まで人手が多くかかっていました。

私がこの種の案件でまず見るのは、人手がかかっている作業の中身です。多くの場合、次の3つに分解できます。

- 誰が視聴してよいかの確認と案内
- 配信後の録画の回収・整理・公開
- 視聴者の端末に合わせた動画の用意

これが、認証・録画管理・動画変換という設計の柱に対応します。

## 端末・通信環境のばらつきという制約

視聴者の端末と回線は、運営側では選べません。PC、スマートフォン、社内回線、自宅回線が混在する前提で作る必要がありました。

ここで私なら、次の方針を取ります。

- ライブ視聴は、状況に応じて品質を落としても止まらないことを優先する
- 録画は、ライブとは別経路で確実に残す
- 後から見る視聴ページは、どの端末でも再生できる形式に統一する

ライブの品質と、アーカイブの互換性を、別の問題として切り分けることが要点です。

## 検討したことと選んだこと

### WebRTC配信

遅延が小さく、講師と受講者の双方向のやり取りに向きます。WebRTC自体は端末側の対応が広い一方、接続の確立にはシグナリングが必要です。この案件ではWebSocketをその用途に使いました。

以下は、シグナリングサーバーの最小構成の例です。実際の案件のコードではなく、考え方を示す一般的な例です。`ws`パッケージを使います。

```javascript:signaling.js
import { WebSocketServer } from "ws";

const wss = new WebSocketServer({ port: 8080 });
// roomId -> Set<WebSocket>
const rooms = new Map();

wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return; // 不正なJSONは無視する
    }
    if (msg.type === "join") {
      ws.roomId = msg.roomId;
      if (!rooms.has(ws.roomId)) rooms.set(ws.roomId, new Set());
      rooms.get(ws.roomId).add(ws);
      return;
    }
    // offer / answer / candidate を同じ部屋の他者へ中継する
    for (const peer of rooms.get(ws.roomId) ?? []) {
      if (peer !== ws && peer.readyState === 1) {
        peer.send(JSON.stringify(msg));
      }
    }
  });
  ws.on("close", () => rooms.get(ws.roomId)?.delete(ws));
});
```

役割は単純で、接続情報を中継するだけです。ただしこのままでは誰でも部屋に入れます。次の認証が必須です。

### 参加者認証

簡単な参加手続きが要件でした。私なら、参加者ごとに期限つきのトークンを発行し、WebSocket接続時に検証します。パスワード入力を挟まず、URLを開くだけで入れる形にできます。

```javascript:auth.js
import jwt from "jsonwebtoken";

const SECRET = process.env.JWT_SECRET; // 環境変数から読む

// 運営側API: 参加者と配信を指定して発行する
export function issueToken(userId, roomId) {
  return jwt.sign({ sub: userId, room: roomId }, SECRET, {
    expiresIn: "6h",
  });
}

// WebSocket接続時に検証する
export function verifyToken(token, roomId) {
  const payload = jwt.verify(token, SECRET); // 失敗時は例外
  if (payload.room !== roomId) throw new Error("room mismatch");
  return payload.sub;
}
```

`join`メッセージにトークンを含め、`verifyToken`に通らなければ接続を閉じます。参加者の登録情報はMySQLの会員テーブルで管理し、発行対象をそこから引くようにすれば、案内の手作業を減らせます。

### 録画管理

録画は、後から探せることが大切です。私なら、配信の単位でメタデータをテーブルに持ちます。

```sql:schema.sql
CREATE TABLE recordings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  room_id VARCHAR(64) NOT NULL,
  source_key VARCHAR(255) NOT NULL,  -- 元ファイルのS3キー
  status ENUM('uploaded','converting','ready','failed')
    NOT NULL DEFAULT 'uploaded',
  output_key VARCHAR(255) NULL,      -- 変換後のS3キー
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_room (room_id)
);
```

状態を持たせると、変換の失敗や未処理を運営側が一覧で把握できます。人手の確認を減らすうえで、ここが効きます。

### FFmpeg変換

元の録画を、どの端末でも再生しやすいH.264/AACのMP4に揃えます。Node.jsから子プロセスとして呼び出す例です。

```javascript:convert.js
import { spawn } from "node:child_process";

export function convert(input, output) {
  return new Promise((resolve, reject) => {
    const args = [
      "-y", "-i", input,
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
      "-c:a", "aac", "-b:a", "128k",
      "-movflags", "+faststart", // 再生開始を早くする
      output,
    ];
    const p = spawn("ffmpeg", args, { stdio: "inherit" });
    p.on("error", reject);
    p.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}`))
    );
  });
}
```

`-movflags +faststart`は、Webでの再生開始を早めるための指定です。変換の前後で`recordings.status`を更新すれば、アップロードから公開までを人手なしで流せます。

## 複数端末での動作検証

この案件では、複数端末で動作を検証しました。私なら、検証は次の観点で組み立てます。

- OSとブラウザの組み合わせごとに、配信・視聴・録画再生を一通り通す
- 回線を絞った状態でも、ライブが止まらないかを見る
- 認証トークンの期限切れや誤ったURLで、意図どおり拒否されるかを見る
- 変換後のMP4を、実際の端末で再生して確認する

とくに変換後の動画は、ファイルが生成されただけでは不十分です。実機で再生して初めて確認になります。

## 結果：運営作業時間を約50%削減

配信準備から参加者管理までの運営作業時間を、約50%削減しました。なお、削減の内訳は工程ごとに実測していません。要因は認証・録画管理・動画変換の自動化にあると見ていますが、これは推測です。

## 同じ課題に直面したら最初にやること

最初に決めるべきことは、技術選定ではありません。私なら次の順で決めます。

1. 運営作業を棚卸しして、人手のかかる工程に時間を書き出す
2. 自動化の対象を、認証・録画・変換のように工程単位で切る
3. 録画の状態遷移（uploaded→converting→ready/failed）を先に決める
4. 視聴者の端末と回線の想定範囲を、運営側と合意する

状態遷移を先に決めると、失敗時の扱いが後から崩れません。

### 落とし穴

- 認証を後付けにすると、URL共有による無断視聴を許しやすい
- 変換を配信サーバーと同じマシンで動かすと、ライブの負荷に影響する。一般には、分離を検討する
- 変換の失敗を通知せずに放置すると、運営の確認作業がかえって増える
- 秘密鍵はコードに書かず、環境変数やシークレット管理に置く

## まとめ

ライブ配信の運営作業は、認証・録画管理・動画変換に分けて自動化すると減らせます。この案件では運営作業時間を約50%削減しました。同様の整理が有効だと考えます。最初に作業の棚卸しと状態遷移の定義をすることを、私は勧めます。

---

私は「Web・業務システム／アプリ開発」をお仕事としてお受けしています。ライブ配信や録画管理のような運営業務の自動化は、この領域の典型的なテーマです。
→ [Web・業務システム／アプリ開発について](https://shanaiai.com/services/system/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
