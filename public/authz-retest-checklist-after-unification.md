---
title: Expressの認可の付け忘れを型とテストで防ぐ：access必須のルート定義
tags:
  - TypeScript
  - Express
  - Security
  - 認可
  - Vitest
private: false
updated_at: '2026-12-15T09:00:13+09:00'
id: 9b53a41fc7e54eceb36b
organization_url_name: null
slide: false
ignorePublish: false
posting_campaign_uuid: null
agreed_posting_campaign_term: false
---
認証・認可を共通部品に統一しても、新しく足したルートで認可の付け忘れが起きると、そこが抜け穴になります。この記事では、ルート定義に「アクセス区分」を必須にして、付け忘れをコンパイルとテストで検出する構成を紹介します。

私は認証・認可の処理を統一する案件に関わりました。そこでの経験から、「共通部品を作ること」と「全ルートが必ず通ること」は別の問題だと考えています。以下の例は、私ならこう組むという一般的なものです。案件で書いたコードそのものではありません。

## 前提

- Node.js と TypeScript、Express
- テストは vitest と supertest
- 認証トークンの検証は別のミドルウェアで済んでいる想定

## 問題：「付ける」方式だと付け忘れが見えない

ルートごとに `router.get("/x", requireAuth, handler)` と書く方式では、付け忘れても動いてしまいます。レビューで見落とすと、本番で初めて気づきます。

そこで方針を逆にします。

- すべてのルートに `access` を必須の項目として持たせる
- 公開するものは `"public"` と明示する
- ガードの付与は登録関数が担い、各ルートでは書かない

## 実装

### ルート定義と登録関数

```typescript:routes.ts
import type { Express, RequestHandler } from "express";

export type Access = "public" | "authenticated" | "admin";
type Method = "get" | "post" | "put" | "patch" | "delete";

export type RouteDef = {
  method: Method;
  path: string;
  access: Access; // 必須。書き忘れると型エラーになる
  handler: RequestHandler;
};

type Guards = Record<Exclude<Access, "public">, RequestHandler>;

export function mount(app: Express, defs: RouteDef[], guards: Guards): void {
  for (const d of defs) {
    const chain: RequestHandler[] =
      d.access === "public" ? [] : [guards[d.access]];
    app[d.method](d.path, ...chain, d.handler);
  }
}
```

`access` が必須なので、書き忘れたルートはビルドで落ちます。`Guards` は `Access` から `"public"` を除いた全区分を持つ必要があります。区分を増やしてガードを実装し忘れた場合も、型エラーになります。

### ルート一覧

```typescript:route-defs.ts
import type { RouteDef } from "./routes";
import { getInvoice, health, listUsers } from "./handlers";

export const routeDefs: RouteDef[] = [
  { method: "get", path: "/health", access: "public", handler: health },
  { method: "get", path: "/api/invoices/:id", access: "authenticated", handler: getInvoice },
  { method: "get", path: "/api/users", access: "admin", handler: listUsers },
];
```

`handlers` の中身は省略します。ここで大事なのは、公開ルートの一覧が `access: "public"` の検索だけで出せることです。レビューではその行だけを見れば済みます。

### 一覧から自動で作るテスト

```typescript:routes.test.ts
import request from "supertest";
import { describe, it, expect } from "vitest";
import { app } from "./app";
import { routeDefs } from "./route-defs";
import { tokenFor } from "./test-helpers"; // 役割別のテスト用トークン発行

const concrete = (p: string) => p.replace(/:\w+/g, "test-id");

describe.each(routeDefs.filter((d) => d.access !== "public"))(
  "$method $path",
  (d) => {
    it("トークンなしは 401", async () => {
      const res = await request(app)[d.method](concrete(d.path));
      expect(res.status).toBe(401);
    });

    if (d.access === "admin") {
      it("一般ロールは 403", async () => {
        const token = await tokenFor("viewer");
        const res = await request(app)
          [d.method](concrete(d.path))
          .set("Authorization", `Bearer ${token}`);
        expect(res.status).toBe(403);
      });
    }
  }
);
```

ルートを足すと、認可の401/403テストも自動で増えます。ただし正常系や他人のデータのテストは別途必要です。

## 動作確認

- `access` を消してビルドし、型エラーになることを確認する
- 一時的に `getInvoice` の区分を `public` に変え、公開一覧に現れることを差分レビューで確認する
- ガードを外して実行し、401 のテストが落ちることを確認する

最後の確認が特に大事です。テストが落ちないなら、そのテストは何も守っていません。

## 落とし穴

- この方式は「ガードを通ること」までしか保証しない。他人のデータに触れないかは、別途 ID 差し替えのテストが必要
- `app.use` や `express.static` など、登録関数を通らない入口は対象外。入口の棚卸しは別に行う
- ジョブやバッチは HTTP を通らないため、同じ考え方で別途確認する
- 403 と 404 のどちらを返すかは仕様次第。テストの期待値は方針に合わせる

## まとめ

- 認可は「付ける」より「付け忘れを型で許さない」形にすると、レビューが楽になる
- ルート一覧から401/403のテストを自動生成すると、追加分の漏れを防ぎやすい
- 私なら、公開ルートの一覧を常に短く保ち、増えたら理由をレビューで必ず確認する

統一は仕組みづくりで、検出は仕組みの外側にも目を向ける作業です。両方を CI に入れておくと、安心して変更を重ねられます。
