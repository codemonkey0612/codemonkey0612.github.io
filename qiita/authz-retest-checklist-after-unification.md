---
title: Expressの認可漏れを登録簿テストで機械的に防ぐ：ルート定義を強制する設計
tags:
  - TypeScript
  - Express
  - Node.js
  - セキュリティ
  - Vitest
private: false
ignorePublish: true
zenn: articles/authz-retest-checklist-after-unification.md
status: failed
---

<!-- autopilot: not posted to Qiita, these checks still failed:
- textlint (line 152): 箇条書き: "である"調 でなければなりません
=> "である"調 であるべき箇所に、次の "ですます"調 の箇所があります: "ます。"
Total:
である  : 3
ですます: 2

- textlint (line 152): 箇条書き: "である"調 でなければなりません
=> "である"調 であるべき箇所に、次の "ですます"調 の箇所があります: "です"
Total:
である  : 3
ですます: 2

-->

Expressで新しいルートを足したとき、認可ミドルウェアの付け忘れをレビューの目視だけで防ぐのは限界があります。この記事では、ルートを「必ずポリシー付きの登録関数」経由でしか作れないようにします。さらに、登録簿から401と403のテストを自動生成する方法を示します。

私は認証・認可を統一する案件（Node.js、TypeScript、JWT、PostgreSQLの構成）でバックエンドを担当しました。以下のコードはその経験を踏まえた「私ならこう組む」という一般的な例で、案件で書いたコードそのものではありません。

## 前提

- Node.js と TypeScript、Express、supertest、Vitest を使う想定である
- トークン検証は `verifyToken` という自前関数に任せる（中身は本記事の対象外）
- ロールと操作の対応表が別にあり、`can(role, action)` で判定できるものとする

## 問題：付け忘れはコードの形では検出できない

`router.get("/x", handler)` と書くことは、Express上では何も妨げられません。認可を付け忘れても、型エラーにもテスト失敗にもなりません。

そこで、認可を「付けるもの」から「付けないと書けないもの」に変えます。

## 手順1：ポリシー付きの登録関数を作る

```typescript:secure-route.ts
import type { RequestHandler, Router } from "express";
import { verifyToken } from "./auth";
import { can, type Action, type Role } from "./rbac";

export type Policy = { kind: "public" } | { kind: "action"; action: Action };
type Method = "get" | "post" | "put" | "patch" | "delete";

export type RouteEntry = { method: Method; path: string; policy: Policy };
export const registry: RouteEntry[] = [];

const guard = (policy: Policy): RequestHandler => async (req, res, next) => {
  if (policy.kind === "public") return next();
  const token = req.headers.authorization?.replace(/^Bearer /, "");
  const user = token ? await verifyToken(token).catch(() => null) : null;
  if (!user) return res.status(401).json({ error: "unauthorized" });
  if (!can(user.role as Role, policy.action)) {
    return res.status(403).json({ error: "forbidden" });
  }
  req.user = user;
  next();
};

export function route(
  router: Router,
  method: Method,
  path: string,
  policy: Policy,
  handler: RequestHandler
): void {
  registry.push({ method, path, policy });
  router[method](path, guard(policy), handler);
}
```

ポイントは3つです。

- `policy` が必須引数なので、書き忘れると型エラーになる
- 公開ルートも `{ kind: "public" }` と明示させる。意図した公開か漏れかを区別できる
- 登録のたびに `registry` へ記録する。これが後のテストの入力になる

`req.user` の型は、`declare global` などで別途拡張しておいてください。

使う側は次のようになります。

```typescript:invoices.ts
import { Router } from "express";
import { route } from "./secure-route";

export const invoiceRouter = Router();

route(invoiceRouter, "get", "/:id", { kind: "action", action: "invoice:read" },
  async (req, res) => {
    // 所有条件つきの取得などをここで行う
    res.json({ id: req.params.id });
  });
```

## 手順2：登録簿から拒否テストを自動生成する

```typescript:registry.test.ts
import request from "supertest";
import { describe, it, expect } from "vitest";
import { app } from "./app"; // 全ルーターを読み込む
import { registry } from "./secure-route";
import { can } from "./rbac";
import { tokenFor } from "./test-helpers";

const roles = ["viewer", "editor", "admin"] as const;
const concrete = (p: string) => p.replace(/:\w+/g, "dummy");

describe.each(registry.filter((r) => r.policy.kind === "action"))(
  "$method $path",
  (entry) => {
    const call = (token?: string) => {
      const req = request(app)[entry.method](concrete(entry.path));
      return token ? req.set("Authorization", `Bearer ${token}`) : req;
    };

    it("トークンなしは401", async () => {
      expect((await call()).status).toBe(401);
    });

    for (const role of roles) {
      if (entry.policy.kind !== "action") continue;
      if (can(role, entry.policy.action)) continue;
      it(`${role} は403`, async () => {
        expect((await call(await tokenFor(role))).status).toBe(403);
      });
    }
  }
);

it("登録簿が空ではない", () => {
  expect(registry.length).toBeGreaterThan(0);
});
```

新しいルートを `route()` で足すだけで、401と、権限のないロールの403が自動で検証されます。テストを書き足す手間がなくなる点が実務では効きます。

## 手順3：生のルート登録を禁止する

登録簿は、`route()` を通ったものしか知りません。直接 `router.get(` と書かれると素通りします。CIで検出します。

```bash:check-raw-routes.sh
#!/usr/bin/env bash
# secure-route.ts 以外での直接登録を検出する
if grep -rnE "(router|app|Router\(\))\.(get|post|put|patch|delete)\(" src/ \
   --include=*.ts | grep -v "secure-route.ts" | grep -v "\.test\.ts"; then
  echo "route() を使わない登録があります"
  exit 1
fi
```

正規表現なので完全ではありません。変数名が違うと拾えないため、ESLintの `no-restricted-syntax` で縛る方法も検討してください。私なら、最終的にはESLintに寄せます。

## 動作確認

- 手順3の確認：`route()` を使わず `invoiceRouter.get(...)` を1つ足し、スクリプトが失敗することを見る
- 手順2の確認：認可の判定を一時的に外し、生成テストが赤になることを確かめる
- 手順1の確認：`route()` のポリシーを `{ kind: "public" }` に変える。`public` はテスト対象から外れるのでテストは通ります。目立つのはレビューの差分だけです

テストが本当に漏れを検出できるかは、手順2の確認で分かります。通るだけのテストは信用しないほうがよいです。

## 落とし穴

- 所有者チェック（他人のIDの差し替え）は、この仕組みでは検出できない。別途、リソース単位のテストが必要である
- `dummy` を入れたパスは404になる場合がある。401と403はハンドラーの前に返るので影響しないが、200の確認には使えない
- ジョブやバッチのようにHTTPを通らない入口は、登録簿の外である
- `public` は増えやすいので、件数をレビューで見る習慣が要る

## まとめ

- 認可は「付けるもの」ではなく「付けないと書けないもの」にする
- 登録簿を入力にすると、拒否テストを自動で網羅できる
- 生のルート登録はCIで止める
- 所有者チェックと非HTTPの入口は、別のテストで補う

本番では、まずルートの登録経路を一本化することを優先します。そのあとにテストを足すほうが、運用が安定すると考えています。
