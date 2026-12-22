---
title: Bearerトークン漏えいに備える：OAuth統一案件の経験から、DPoP導入前に見直す4点
emoji: 🔐
type: tech
topics:
  - security
  - oauth
  - jwt
  - api
published: true
published_at: 2026-12-24 09:00
---

Bearerトークンは「持っている人が使える」ため、漏えいした時点で攻撃者もAPIを呼べます。DPoP（RFC 9449）はこの弱点に対し、トークンをクライアントの鍵に結び付けて盗用を難しくします。ただしXSSやサーバー側の認可漏れまでは防ぎません。導入前に有効期限・保管場所・操作ログ・API認可の4点を見直したい、バックエンドやセキュリティ担当のエンジニア向けの記事です。

## Bearerトークンの弱点：盗まれたら誰でも使える

Bearerトークンは、`Authorization: Bearer xxx` を付けて送るだけでAPIを呼べる方式です。クライアントが誰かは確認されません。ログへの混入、プロキシの記録、端末のマルウェア、XSSなどで文字列が漏れれば、有効期限まで第三者が使えます。

TLSで通信路を守っても、端末側やログ側からの漏えいは防げません。そこで「トークン文字列だけでは使えない」状態を作るのが、送信者制約（sender-constrained）トークンの考え方です。

## DPoP（RFC 9449）の仕組み：公開鍵に結び付けたProof JWT

DPoPの仕様は [RFC 9449](https://www.rfc-editor.org/rfc/rfc9449.pdf) です。流れは次のとおりです。

- クライアントが鍵ペアを生成し、秘密鍵は外に出さない
- リクエストごとに、秘密鍵で署名したProof JWTを `DPoP` ヘッダーで送る
- 認可サーバーは、アクセストークンにその公開鍵のサムプリント（`cnf.jkt`）を埋め込む
- リソースサーバーは、Proofの鍵とトークン内の `cnf.jkt` が一致するかを確認する

Proof JWTのヘッダーには `typ: dpop+jwt`、`alg`、公開鍵 `jwk` が入ります。ペイロードには主に次の項目があります。

- `jti`：Proofの一意なID
- `htm`：HTTPメソッド
- `htu`：クエリとフラグメントを除いた対象URI
- `iat`：発行時刻
- `ath`：アクセストークンのSHA-256ハッシュ（base64url）
- `nonce`：サーバーが要求した場合のみ

これらの項目の整理は、[WorkOSの解説記事](https://workos.com/blog/dpop-rfc-9449-explained)も参考になります。実装時は必ずRFC本文で確認してください。

## DPoPで防げること・防げないこと

### 防げること

トークン文字列だけが漏れたケースです。ログやキャッシュから文字列を拾っても、攻撃者は秘密鍵を持たないため有効なProofを作れません。Proofには `htm` と `htu` が入るので、別のメソッドやURLへの使い回しも検出できます。

### 防げないこと

- XSSで動くスクリプトが、ブラウザ内でクライアント自身に署名させる攻撃
- 秘密鍵ごと端末が侵害されたケース
- サーバー側の認可漏れ（本来見えないデータを、正規トークンで見られる問題）
- 過剰な権限スコープやロールの設計ミス

DPoPが確認するのは「このトークンを持つのは鍵の持ち主か」です。「この主体にこの操作を許してよいか」は確認しません。後者はAPI側の認可の仕事です。

## 導入前に見直す4点

私は、ある中堅IT企業向けWebアプリで、機能ごとにばらばらだった認証・権限管理をOAuth 2.0・JWT・ロールベースアクセス制御で統一する案件を担当しました（2022年4月〜2023年2月、5名体制、私はバックエンド・セキュリティ開発）。トークン管理、API認可、操作ログの整備が含まれていました。以下はこの経験を踏まえ、私ならこの順で確認する、という整理です。

### 1. 有効期限

アクセストークンの寿命が長いほど、漏えい時の被害期間が延びます。DPoPを入れても、鍵ごと盗まれれば期限まで使われます。私なら次を確認します。

- アクセストークンは短命（数分〜十数分程度が一般的）にしているか
- リフレッシュトークンのローテーションと再利用検知があるか
- ログアウトや権限変更の際に失効できるか

### 2. 保管場所

DPoPの強みは、秘密鍵を取り出せない形で持てる場合に出ます。ブラウザなら、WebCryptoで `extractable: false` の鍵を作り、IndexedDBに保存する構成が一般的です。`localStorage` にトークンと鍵を並べて置くと、効果が薄れます。

ネイティブアプリならKeychainやKeystoreなど、OSの保護領域を使えるかを確認します。サーバー間通信なら、鍵をシークレット管理サービスに置けるかが論点です。

### 3. 操作ログ

ログはトークン漏えいの入口にも、検知の手段にもなります。

- `Authorization` と `DPoP` ヘッダーをログに出さない（マスクする）
- アクセスログにはトークン全体ではなく、`jti` や主体IDなどの識別子を残す
- 「誰が・どのロールで・何に対して・許可/拒否」を記録する
- 同一トークンが異なる鍵のProofで使われた場合のように、検証失敗を監視できるようにする

### 4. API認可

DPoPを入れる前に、認可がエンドポイントごとにばらついていないかを確認します。私なら、認可チェックを共通ミドルウェアに集約します。そのうえで、リソースの所有者確認（他人のIDを指定しても通らないか）を各ハンドラーでテストします。DPoPで盗用を防いでも、ここが抜けていれば正規ユーザーのトークンで不正アクセスが成立します。

## Node.js/TypeScriptでProof JWTを検証する最小実装の考え方

リソースサーバー側の検証の骨格です。ライブラリは [jose](https://github.com/panva/jose) を使う想定です。バージョンにより細部が異なるため、導入時に公式ドキュメントで確認してください。

```typescript:dpop.ts
import { createHash } from "node:crypto";
import { jwtVerify, EmbeddedJWK, calculateJwkThumbprint } from "jose";

export interface ReplayStore {
  // 初めて見た jti なら true を返し、TTL 付きで記録する
  add(jti: string, ttlSeconds: number): Promise<boolean>;
}

export async function verifyDpop(params: {
  proof: string;          // DPoP ヘッダーの値
  method: string;         // 実際のHTTPメソッド
  url: string;            // クエリ・フラグメントを除いた自サービスのURL
  accessToken: string;    // Bearer ではなく DPoP スキームで受け取った値
  cnfJkt: string;         // アクセストークン内の cnf.jkt
  store: ReplayStore;
}): Promise<void> {
  const { payload, protectedHeader } = await jwtVerify(
    params.proof,
    EmbeddedJWK,
    {
      typ: "dpop+jwt",
      algorithms: ["ES256"],   // 対称鍵・none は許可しない
      maxTokenAge: "60s",      // iat が古いProofを拒否
      clockTolerance: 5,
    },
  );

  if (payload.htm !== params.method) throw new Error("htm mismatch");
  if (payload.htu !== params.url) throw new Error("htu mismatch");

  const ath = createHash("sha256")
    .update(params.accessToken)
    .digest("base64url");
  if (payload.ath !== ath) throw new Error("ath mismatch");

  const jkt = await calculateJwkThumbprint(protectedHeader.jwk!, "sha256");
  if (jkt !== params.cnfJkt) throw new Error("jkt mismatch");

  if (typeof payload.jti !== "string") throw new Error("jti missing");
  const fresh = await params.store.add(payload.jti, 120);
  if (!fresh) throw new Error("replayed proof");
}
```

各部分の意図は次のとおりです。

- `EmbeddedJWK`：Proofのヘッダーにある公開鍵で署名を検証する。ただし、ヘッダーの鍵が正しい鍵だとは保証されない
- `cnfJkt` との比較：これが「トークンと鍵の結び付き」の本体。アクセストークン自体の検証（署名・期限・audience）は別に先に行う
- `ath`：Proofが今回のアクセストークン向けであることを確認する
- `jti` ストア：同じProofの再利用を検知する。複数台構成ならRedisなど共有ストアが必要
- `htu`：本番ではリバースプロキシ越しのスキームやホスト名の差に注意し、正規化したURLで比較する

nonceの扱い（サーバーが `DPoP-Nonce` ヘッダーで要求する仕組み）や、`WWW-Authenticate` のエラー応答は、このコードに含めていません。仕様に沿って追加が必要です。

## 私なら本番でこう進める：段階導入と注意点

一気に切り替えると、クライアント側の鍵管理でつまずきやすいです。私なら次の順で進めます。

- まず4点の見直しを先に行う。短命化、ログのマスク、認可の集約は、DPoPなしでも効果が出る
- 認可サーバーとリソースサーバーがDPoPに対応しているかを確認する。マネージドの認証基盤を使う場合は、公式ドキュメントで対応状況を確認する
- リソースサーバーで「検証するが拒否はしない」モードを作り、失敗率をログで見る
- 対象を機微なAPIや管理系から絞って必須化する
- Bearerの併用期間と廃止時期を決め、利用者に周知する

### 注意点

- jtiストアの障害時の挙動（拒否か許容か）を先に決める
- 時刻ずれでiat検証が落ちるクライアントがある
- 鍵の紛失時は再ログインさせる設計にする
- 鍵ローテーションの手順を用意する
- 「DPoPを入れたので安全」とせず、XSS対策（CSPや出力エスケープ）とAPI認可のテストは別に続ける

## まとめ

- Bearerトークンは、文字列が漏れたら使われる
- DPoPはトークンを鍵に結び付け、文字列だけの盗用を防ぐ
- XSSや認可漏れ、端末ごとの侵害は防げない
- 導入前に、有効期限・保管場所・操作ログ・API認可の4点を整える
- 検証は `typ`・`alg`・`htm`・`htu`・`ath`・`jkt`・`jti` を確認し、段階的に必須化する

---
私は「不具合調査・コードレビュー・セキュリティ診断」をお仕事としてお受けしています。トークン管理や認可の抜けは、実装を読んで確認しないと見つけにくいため、DPoP導入前の点検にも対応できます。
→ [不具合調査・コードレビュー・セキュリティ診断について](https://shanaiai.com/services/quality/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
