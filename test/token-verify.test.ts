import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import BetterSqlite3 from "better-sqlite3";
import { getMigrations } from "better-auth/db/migration";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import type { AuthEnv } from "../src/env";

const env: AuthEnv = {
  BETTER_AUTH_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
  BETTER_AUTH_URL: "http://localhost:8787",
  DB: undefined as never,
};
const API_URL = "https://api.amazecc.com/api/cabshare/auth";
const b64 = (v: string | Buffer) => Buffer.from(v).toString("base64url");
const sha = (v: string) => createHash("sha256").update(v).digest("base64url");
const later = () => new Date(Date.now() + 3_600_000).toISOString();
const earlier = () => new Date(Date.now() - 1000).toISOString();

type Keys = { privateKey: KeyObject; jwk: { kty: string; crv: string; x: string; y: string } };
function newKeys(): Keys {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { privateKey, jwk: publicKey.export({ format: "jwk" }) as Keys["jwk"] };
}
const jkt = ({ jwk }: Keys) => sha(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }));

/** Same proof shape as the app's src/lib/dpop.ts. */
function makeProof(keys: Keys, token: string, over: Record<string, unknown> = {}) {
  const header = b64(JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk: { ...keys.jwk, key_ops: ["verify"], ext: true } }));
  const body = b64(
    JSON.stringify({ jti: randomUUID(), htm: "POST", htu: API_URL, iat: Math.floor(Date.now() / 1000), ath: sha(token), ...over })
  );
  const signature = sign("sha256", Buffer.from(`${header}.${body}`), { key: keys.privateKey, dsaEncoding: "ieee-p1363" });
  return `${header}.${body}.${b64(signature)}`;
}

describe("POST /token/verify", () => {
  let auth: ReturnType<typeof createAuth>;
  let db: BetterSqlite3.Database;
  let keys: Keys;
  let token: string;

  beforeAll(async () => {
    db = new BetterSqlite3(":memory:");
    auth = createAuth(env, db);
    await (await getMigrations(auth.options)).runMigrations();
    db.prepare(`INSERT INTO oauthClient (id, clientId, redirectUris) VALUES ('c1', 'amazecc-web', '[]')`).run();
  });

  beforeEach(() => {
    keys = newKeys();
    token = randomUUID();
    const now = new Date().toISOString();
    db.exec(`DELETE FROM oauthAccessToken; DELETE FROM session; DELETE FROM user; UPDATE oauthClient SET disabled = 0;`);
    db.prepare(
      `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, role, permissions, vtopRegNo)
       VALUES ('u1', 'Test Student', 'student@example.com', 0, ?, ?, 'admin', 'qbank', '25BCE0001')`
    ).run(now, now);
    db.prepare(
      `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES ('s1', 'session-token', 'u1', ?, ?, ?)`
    ).run(later(), now, now);
    db.prepare(
      `INSERT INTO oauthAccessToken (id, token, clientId, sessionId, userId, expiresAt, createdAt, confirmation, scopes)
       VALUES ('t1', ?, 'amazecc-web', 's1', 'u1', ?, ?, ?, '["openid"]')`
    ).run(sha(token), later(), now, JSON.stringify({ jkt: jkt(keys) }));
  });

  async function verify(over: Record<string, unknown> = {}) {
    const res = await auth.handler(
      new Request("http://localhost:8787/api/auth/token/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, proof: makeProof(keys, token), method: "POST", url: API_URL, ...over }),
      })
    );
    return { status: res.status, cache: res.headers.get("cache-control"), body: (await res.json()) as any };
  }
  const expectInactive = async (over?: Record<string, unknown>) => {
    const { status, body } = await verify(over);
    expect(status).toBe(200);
    expect(body).toEqual({ active: false });
  };

  it("returns the user for a live token with a matching proof", async () => {
    const res = await verify();
    expect(res).toMatchObject({ status: 200, cache: "no-store" });
    expect(res.body).toEqual({
      active: true,
      user: {
        id: "u1",
        email: "student@example.com",
        name: "Test Student",
        role: "admin",
        permissions: "qbank",
        vtopRegNo: "25BCE0001",
      },
    });
  });

  it("accepts each proof only once", async () => {
    const proof = makeProof(keys, token);
    expect((await verify({ proof })).body.active).toBe(true);
    await expectInactive({ proof });
  });

  it("rejects proofs for another URL, method, token, key or time", async () => {
    await expectInactive({ proof: makeProof(keys, token, { htu: "https://evil.example/api/cabshare/auth" }) });
    await expectInactive({ proof: makeProof(keys, token, { htm: "GET" }) });
    await expectInactive({ proof: makeProof(keys, "another-token") });
    await expectInactive({ proof: makeProof(newKeys(), token) });
    await expectInactive({ proof: makeProof(keys, token, { iat: Math.floor(Date.now() / 1000) - 301 }) });
    await expectInactive({ proof: "not-a-proof" });
  });

  it("rejects unknown, expired, revoked and unbound tokens", async () => {
    await expectInactive({ token: "unknown", proof: makeProof(keys, "unknown") });
    db.prepare("UPDATE oauthAccessToken SET confirmation = NULL").run();
    await expectInactive();
    db.prepare("UPDATE oauthAccessToken SET confirmation = ?, expiresAt = ?").run(JSON.stringify({ jkt: jkt(keys) }), earlier());
    await expectInactive();
    db.prepare("UPDATE oauthAccessToken SET expiresAt = ?, revoked = ?").run(later(), earlier());
    await expectInactive();
  });

  it("rejects a disabled client, an ended session and a banned user", async () => {
    db.prepare("UPDATE oauthClient SET disabled = 1").run();
    await expectInactive();
    db.prepare("UPDATE oauthClient SET disabled = 0").run();
    db.prepare("UPDATE session SET expiresAt = ?").run(earlier());
    await expectInactive();
    db.prepare("UPDATE session SET expiresAt = ?").run(later());
    db.prepare("UPDATE user SET banned = 1").run();
    await expectInactive();
  });

  it("requires every field", async () => {
    expect((await verify({ proof: undefined })).status).toBe(400);
  });
});
