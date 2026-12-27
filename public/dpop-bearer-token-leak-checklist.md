---
title: DPoPのjti再利用検知をRedisで原子的に実装し、htuのプロキシずれも潰す
tags:
  - OAuth
  - DPoP
  - Redis
  - TypeScript
  - Node.js
private: false
updated_at: '2026-12-24T09:00:16+09:00'
id: f995edf82e768685b3f0
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
DPoPのリソースサーバーを実装すると、最後に詰まりやすいのが「jtiの再利用検知」と「htuの比較」です。この記事では、Redisの1コマンドで再利用検知を原子的にする方法と、リバースプロキシ越しでもhtuがずれない作り方を、動くコードで示します。Proof JWTの署名検証そのものは扱いません。

## 前提

- Node.js 20以上、TypeScript
- Redis（単一でもクラスタでも可）とioredis
- アクセストークン自体の検証（署名・期限・audience）は済んでいる前提

DPoPの仕様は [RFC 9449](https://www.rfc-editor.org/rfc/rfc9449.pdf) です。4.3節にProofの検証項目があり、`typ` が `dpop+jwt` であること、`ath` がアクセストークンのハッシュと一致すること、トークンに結び付いた公開鍵とProofの鍵が一致することなどが並びます。この記事はその中で、実装が環境依存になりやすい2点に絞ります。

## 問題1：jtiの記録が非原子的だと再送を通してしまう

素朴な実装は、Redisに `GET` して無ければ `SET` する形です。しかし同じProofが同時に2リクエスト届くと、両方が「未使用」と判断します。再利用検知が破れる典型です。

解決は、`SET key value EX ttl NX` を1コマンドで発行することです。NXは「キーが無いときだけ書く」、EXは有効期限です。戻り値が `OK` なら初見、`null` なら再利用です。

```typescript:replay-store.ts
import Redis from "ioredis";

export interface ReplayStore {
  // 初めて見たjtiならtrue。Redis障害時は例外を投げる
  add(jti: string, ttlSeconds: number): Promise<boolean>;
}

export class RedisReplayStore implements ReplayStore {
  constructor(private readonly redis: Redis, private readonly prefix = "dpop:jti:") {}

  async add(jti: string, ttlSeconds: number): Promise<boolean> {
    // jtiは攻撃者が選べる文字列なので、長さを制限してからキーにする
    if (jti.length === 0 || jti.length > 256) return false;
    const res = await this.redis.set(this.prefix + jti, "1", "EX", ttlSeconds, "NX");
    return res === "OK";
  }
}
```

ポイントは次のとおりです。

- 1コマンドなので、同時リクエストでも片方だけが `OK` になる
- TTLは「iatの許容幅＋時計ずれ」より長くする。Proofを60秒まで受けるなら、120秒程度が目安
- jtiの長さを制限し、巨大なキーでメモリを使われるのを防ぐ
- キーの衝突を避けるため、公開鍵のサムプリントも含める案もある。jkt付きのキーにする案を私なら選ぶ

### 障害時はどうするか

Redisが落ちたときに通すか拒否するかは、先に決めておきます。私なら、機微なAPIは拒否（fail closed）にします。一般向けの参照APIは、アラートを出した上で許容する選択もあり得ます。例外を握りつぶして `true` を返す実装だけは避けたいです。

## 問題2：htuがプロキシ越しで一致しない

`htu` は、クエリとフラグメントを除いた対象URIです。アプリがTLS終端の背後にあると、`req.protocol` や `Host` が内部の値になり、クライアントが署名したURLと一致しません。

私の考えでは、`Host` や `X-Forwarded-*` を信用して組み立てるのは避けるべきです。攻撃者がヘッダーを操作できる経路があると、比較自体が骨抜きになります。公開URLの基底を設定値で固定し、パスだけをリクエストから取ります。

```typescript:htu.ts
const PUBLIC_BASE = process.env.PUBLIC_BASE_URL ?? "https://api.example.com";

export function expectedHtu(originalUrl: string): string {
  // originalUrlは "/v1/items?x=1" のような形。クエリとフラグメントを落とす
  const u = new URL(originalUrl, PUBLIC_BASE);
  return new URL(u.pathname, PUBLIC_BASE).toString();
}
```

`new URL` はホスト名の小文字化や既定ポートの省略をするので、設定値とクライアント側の表記の差を吸収しやすいです。パスの末尾スラッシュやパーセントエンコードの扱いは、クライアントとサーバーで揃っているかを実機で確認してください。

## 組み立て：検証関数への接続

検証関数がすでにあるなら、差し替えるのは2か所だけです。

```typescript:usage.ts
import { RedisReplayStore } from "./replay-store";
import { expectedHtu } from "./htu";
import Redis from "ioredis";

const store = new RedisReplayStore(new Redis(process.env.REDIS_URL!));

// Expressのハンドラー内
// await verifyDpop({
//   proof: req.header("DPoP")!,
//   method: req.method,
//   url: expectedHtu(req.originalUrl),
//   accessToken, cnfJkt, store,
// });
```

## 動作確認

curlで同じProofを2回送るのが一番早いです。

- 1回目は成功し、2回目は `replayed proof` 相当のエラーで拒否される
- 同じProofを並列に20本送り、成功が1本だけになる
- `redis-cli TTL dpop:jti:<値>` で、有効期限が設定されている
- プロキシ経由と直接で、同じ署名のProofが通る
- `Host` ヘッダーを偽装しても、比較結果が変わらない

並列の確認は、`xargs -P` などで十分です。

## 落とし穴

- ログに `DPoP` ヘッダー全体を出さない。jtiだけを識別子として残す
- クラスタ構成でキーが別シャードに散るのは問題ない。jti単位の1キーで完結する
- 複数リージョンでRedisが分かれていると、リージョンをまたぐ再送は検知できない
- Redisの再起動でメモリ上のキーが消える設定だと、その間は再送が通る。TTLが短いので影響は限定的だが、設計として把握しておく

## まとめ

- jtiの再利用検知は `SET NX EX` の1コマンドで原子的にする
- Redis障害時の挙動は、APIの機微度ごとに先に決める
- htuは `Host` ではなく、設定した公開URLの基底から組み立てる
- 後の手戻りを減らすため、認証まわりの周辺の取り決めは先に固めておく
- 並列送信とプロキシ経由の2種類のテストを、CIに入れておく
