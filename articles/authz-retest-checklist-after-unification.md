---
title: 認証・認可を統一した案件から考える、権限の「抜け」を再テストで見つける4つの観点
emoji: 🔐
type: tech
topics:
  - security
  - authorization
  - oauth
  - nodejs
  - typescript
published: true
published_at: 2026-12-15 09:00
---

認証・認可の実装を一本化したあとに、権限の「抜け」を見つけるための再テストの観点を4つに整理します。機能ごとに実装がばらばらだった既存Webアプリを統一した案件の経験がもとです。統一後の品質確認を任された、バックエンドエンジニアやレビュー担当の方に向けて書きました。

なお、コードやテストの例はすべて「私ならこう組む」という一般的な例です。案件で実際に書いたコードそのものではありません。

## 案件の状況：機能ごとに認証・権限の実装がばらばらだった

私が関わったのは、中堅IT企業向けWebアプリのセキュリティ強化案件です。期間は2022年4月から2023年2月で、体制はPM1名、エンジニア3名、運用担当1名の5名でした。私の役割はバックエンド・セキュリティ開発で、既存システム調査、認証設計、API保護、権限管理、セキュリティテストを担当しました。

課題は、機能ごとに認証・権限管理の実装がばらばらで、アクセス制御に一貫性がないことでした。不適切なデータアクセスへの対策も必要でした。

対応としては、次のものを整備しました。

- OAuth 2.0 とトークン管理
- ロールベースアクセス制御
- 入力値検証
- API認可
- 操作ログ

あわせて、脆弱性につながる処理を調べて修正し、再テストしました。結果として認証・認可の処理を統一でき、アクセス管理の運用負担を軽減して、安全に運用を続けられる基盤を整えました。技術スタックは Node.js、TypeScript、JWT、PostgreSQL、AWS で、考え方の軸には OWASP を置いています。

## 統一しただけでは終わらない：私が再テストを重視した理由

認可の実装を統一すると、「共通の仕組みを通っているから安全」と考えたくなります。しかし私なら、統一は半分でしかないと考えます。理由は3つあります。

- 共通の仕組みに載せ替える途中で、古い経路が残りやすいこと
- 共通部品は「呼ばれたとき」にだけ働くこと
- 認可の判断が「ロールが合うか」で止まり、「そのデータが本人のものか」まで届かないことがあること

OWASP が Top 10 で壊れたアクセス制御（Broken Access Control）を扱っているのも、こうした抜けが実装の随所で起きやすいからだと私は理解しています。API 向けには、オブジェクト単位の認可の不備を扱う項目もあります。

ですから私なら、統一作業の完了条件に「再テストで抜けがないことの確認」を最初から入れます。以下の4観点は、そのときの確認の軸です。

## 観点1：APIごとの認可が通っているか（たとえばIDの差し替え）

最初に見るのは、全APIエンドポイントに認可が掛かっているかです。次に、認可が「リソースの持ち主」まで見ているかを確認します。

たとえば `GET /api/invoices/:id` があるとします。ログイン済みなら誰でも通り、`:id` を他人のものに差し替えても返ってくる。これが典型的な抜けです。認証は通っていても、認可が足りません。

### 私ならこう直す

認可の判断をルートごとに書かず、リソース取得と同時に所有条件を SQL に含めます。

```typescript:invoices.ts
import { Router } from "express";
import type { Pool } from "pg";

export function invoiceRouter(pool: Pool): Router {
  const r = Router();

  r.get("/:id", async (req, res) => {
    // req.user は認証ミドルウェアが検証済みトークンから設定する前提
    const { id: userId, tenantId } = req.user!;
    const { rows } = await pool.query(
      `SELECT id, amount, status
         FROM invoices
        WHERE id = $1 AND tenant_id = $2 AND owner_id = $3`,
      [req.params.id, tenantId, userId]
    );
    // 他人のIDでも「存在しない」と同じ応答にして、存在有無を漏らさない
    if (rows.length === 0) return res.status(404).json({ error: "not_found" });
    res.json(rows[0]);
  });

  return r;
}
```

ポイントは3つあります。

- 条件に `tenant_id` と `owner_id` を含め、取得した後に比較する処理を挟まないこと
- 他人のリソースには 403 ではなく 404 を返す方針も選べること（どちらにするかは仕様次第）
- パラメータはプレースホルダで渡し、SQL を文字列連結しないこと

### 再テストの組み方

エンドポイント一覧とロールの組み合わせを表にして、機械的に叩きます。私なら、ルート定義から一覧を自動で取り出し、テストの網羅漏れも検出できるようにします。

```typescript:authz.test.ts
import request from "supertest";
import { describe, it, expect } from "vitest";
import { app } from "./app";
import { tokenFor } from "./test-helpers"; // テスト用に発行したトークン

describe("IDの差し替え", () => {
  it("他人の請求書は取得できない", async () => {
    const tokenA = await tokenFor("userA");
    const tokenB = await tokenFor("userB");
    // userA の請求書IDを事前に用意しておく
    const invoiceIdOfA = "11111111-1111-1111-1111-111111111111";

    const own = await request(app)
      .get(`/api/invoices/${invoiceIdOfA}`)
      .set("Authorization", `Bearer ${tokenA}`);
    expect(own.status).toBe(200);

    const other = await request(app)
      .get(`/api/invoices/${invoiceIdOfA}`)
      .set("Authorization", `Bearer ${tokenB}`);
    expect(other.status).toBe(404);
  });

  it("トークンなしは拒否される", async () => {
    const res = await request(app).get("/api/invoices/anything");
    expect(res.status).toBe(401);
  });
});
```

見るのは GET だけではありません。PUT、PATCH、DELETE、そして一覧取得や CSV 出力のような横串の API も同じ形で差し替えを試します。一覧系は、絞り込み条件が抜けていると全件が返るため、特に見落としやすい箇所です。

## 観点2：入力値検証とロール別アクセスの抜けを洗う

次は、入力値の検証と、ロールごとの操作可否です。

### 入力値検証

リクエストボディをそのまま更新処理に渡すと、本来触れさせない項目を書き換えられます。これは mass assignment と呼ばれる問題です。

たとえば、ユーザー更新 API が `{ "name": "...", "role": "admin" }` をそのまま保存してしまうケースです。スキーマで許可する項目を明示します。

```typescript:validate.ts
import { z } from "zod";

// 許可する項目だけを定義し、未知の項目は拒否する
export const updateProfileSchema = z
  .object({
    name: z.string().min(1).max(100),
    email: z.string().email(),
  })
  .strict();

export function parseOrThrow<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    const err = new Error("invalid_input");
    (err as any).status = 400;
    throw err;
  }
  return result.data;
}
```

`.strict()` により、`role` のような余計な項目を含むリクエストは 400 になります。再テストでは、許可していない項目を混ぜたリクエストを送り、400 になるか、少なくとも無視されることを確認します。

あわせて、型違い、極端に長い文字列、負数、配列の代わりにオブジェクトを渡すケースも試します。

### ロール別アクセス

ロールごとの許可を、コードに散らさず一か所の定義にまとめます。

```typescript:rbac.ts
type Role = "viewer" | "editor" | "admin";
type Action = "invoice:read" | "invoice:write" | "user:manage";

const permissions: Record<Role, Action[]> = {
  viewer: ["invoice:read"],
  editor: ["invoice:read", "invoice:write"],
  admin: ["invoice:read", "invoice:write", "user:manage"],
};

export function can(role: Role, action: Action): boolean {
  return permissions[role].includes(action);
}
```

テストは、ロール×操作の全組み合わせを回します。許可されるべき組み合わせだけでなく、拒否されるべき組み合わせを網羅するのが肝です。「editor が `user:manage` を叩いたら 403」というテストが、権限昇格の抜けを見つけます。

注意点として、フロントエンドでボタンを隠しているだけの機能が残っていないかも確認します。画面に出ないことと、APIが拒否することは別です。再テストは画面ではなく、必ず API に対して直接行います。

## 観点3：操作ログで「誰が何をしたか」を追えるか

認可が正しく動いていても、問題が起きたときに追跡できなければ運用では困ります。OWASP Top 10 にも、ログと監視の不足を扱う項目があります。

私なら、次の項目を最低限、ログに残します。

- 誰が（ユーザーID、テナントID）
- 何を（操作名、対象リソースのID）
- いつ（タイムスタンプ）
- 結果（成功、拒否、エラー）
- どこから（リクエストID、接続元）

特に、拒否された操作も記録します。IDの差し替えを試す挙動は、拒否ログの連続として現れるためです。

```typescript:audit.ts
import { randomUUID } from "node:crypto";

type AuditEvent = {
  actorId: string | null;
  tenantId: string | null;
  action: string;
  resourceId?: string;
  outcome: "allowed" | "denied" | "error";
  requestId: string;
};

export function audit(e: AuditEvent): void {
  // 標準出力に1行のJSONで出し、収集基盤側で検索できるようにする
  console.log(JSON.stringify({ type: "audit", ts: new Date().toISOString(), ...e }));
}

export const newRequestId = () => randomUUID();
```

ログに入れてはいけないものもあります。パスワード、アクセストークン、リフレッシュトークン、個人情報の本文です。再テストでは、ログを実際に検索して、これらが混入していないかも確認します。

確認の仕方はシンプルです。テストで「他人のデータに触れた」操作を試し、ログから「誰が、何に、拒否されたか」を1分で言い当てられるかを見ます。言い当てられなければ、項目が足りません。

## 観点4：修正後の再テストをどう回すか

最後は、再テストそのものの進め方です。私なら次の順で組みます。

1. 抜けの一覧を、再現手順つきで記録する
2. 修正前に、その抜けを再現する失敗テストを書く
3. 修正して、テストが通ることを確認する
4. 周辺の同種エンドポイントにも同じテストを広げる
5. 回帰テストとして CI に入れる

2が大事です。失敗するテストを先に作ると、直ったことの証拠が残り、後の変更で抜けが再発したときにも検出できます。

4は、見落としが一番出る工程です。ひとつのエンドポイントで IDの差し替えが見つかったなら、同じ書き方をしている他のエンドポイントにも同じ穴があると考えます。リポジトリ内で、所有条件のない `WHERE id = $1` のような取得を検索するだけでも、候補はかなり絞れます。

```bash
# 所有条件なしでIDだけを条件にしているクエリの候補を洗い出す例
grep -rnE "WHERE\s+id\s*=\s*\\\$1\s*[\`\"']" src/ | grep -v test
```

この検索は候補を挙げるだけで、判定はできません。ヒットした箇所を人が読み、本当に所有条件が必要かを判断します。

CI には、次の3種類を入れておくと運用が楽になります。

- ロール×操作の拒否テスト（観点2）
- 他人のIDを使った差し替えテスト（観点1）
- ログに秘密情報が出ていないかのテスト（観点3）

### 見落としやすい落とし穴

- トークンの期限切れや失効後のアクセスが拒否されるかを見ていない
- 旧バージョンの API や、管理用の裏口の URL が残っている
- テストで管理者トークンしか使っておらず、一般ロールを試していない
- 非同期ジョブや CSV エクスポートが、認可を通らずに DB を直接読んでいる

特に最後の項目は、統一作業から漏れやすい経路です。HTTP のルート以外にも、データに触れる入口がないかを棚卸しします。

## 同じ課題に直面したら最初にやること

認証・認可がばらばらな既存アプリに向き合うなら、私は最初にコードを直さず、現状の地図を作ります。

1. データに触れる入口を全部書き出す（HTTP のルート、ジョブ、バッチ、エクスポート）
2. 各入口に、認証・ロール・所有条件・入力検証・ログの5項目が揃っているかを一覧にする
3. 抜けの多い入口から順に、失敗するテストを先に書く
4. 共通の認可部品に載せ替え、テストが通ることを確認する
5. 同じ型の抜けを他の入口にも広げて探し、CI に回帰テストとして入れる

統一は、仕組みを作る作業です。抜けを見つけるのは、再テストの作業です。両方がそろって初めて、安全に運用を続けられる基盤になります。

## まとめ

- 認証・認可を統一しても、古い経路や所有条件の欠落が残ることがある
- 観点1：APIごとの認可と、IDの差し替えへの耐性
- 観点2：入力値検証とロール×操作の拒否テスト
- 観点3：拒否も含めて「誰が何をしたか」を追えるログ
- 観点4：失敗テストを先に書き、同種の箇所へ広げて CI に入れる流れ

---

私は「不具合調査・コードレビュー・セキュリティ診断」をお仕事としてお受けしています。認証・認可の統一後に残る権限の抜けを洗い出す再テストは、まさにこのサービスで扱う内容です。
→ [不具合調査・コードレビュー・セキュリティ診断について](https://shanaiai.com/services/quality/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
