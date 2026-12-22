import { APIError, createAuthEndpoint } from "better-auth/api";
import { createDpopReplayStore, enforceDpopBinding, isDpopBindingError } from "better-auth/oauth2";
import { z } from "zod";

/**
 * POST /api/auth/token/verify - lets a first-party API that has no access to
 * this database check a DPoP-bound access token it received.
 *
 * No client secret is needed: the caller must already hold a live token AND a
 * fresh proof signed by the token's own key for exactly this method and URL.
 * Each proof is accepted once.
 *
 * `url` must be the API's own public URL for the request. An API must never
 * copy it from the proof or from an unchecked Host header, or a proof made for
 * another service would be accepted.
 */

interface AccessTokenRow {
  clientId: string;
  sessionId?: string | null;
  userId?: string | null;
  expiresAt: Date | string | number;
  revoked?: Date | string | null;
  confirmation?: unknown;
}

const isPast = (value: Date | string | number) => !(new Date(value).getTime() > Date.now());

/** Same SHA-256/base64url form in which the OAuth provider stores tokens. */
async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Buffer.from(digest).toString("base64url");
}

function parseConfirmation(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export const tokenVerify = () => ({
  id: "amaze-token-verify",
  endpoints: {
    verifyToken: createAuthEndpoint(
      "/token/verify",
      {
        method: "POST",
        body: z.object({
          token: z.string().min(1).max(4096),
          proof: z.string().min(1).max(8192),
          method: z.string().min(1).max(16),
          url: z.url().max(2048),
        }),
      },
      async (ctx) => {
        ctx.setHeader("cache-control", "no-store");
        const { token, proof, method, url } = ctx.body;
        const inactive = () => ctx.json({ active: false as const });
        const { adapter, internalAdapter } = ctx.context;

        const row = await adapter.findOne<AccessTokenRow>({
          model: "oauthAccessToken",
          where: [{ field: "token", value: await hashToken(token) }],
        });
        if (!row?.userId || row.revoked || isPast(row.expiresAt)) return inactive();

        const client = await adapter.findOne<{ disabled?: boolean | null }>({
          model: "oauthClient",
          where: [{ field: "clientId", value: row.clientId }],
        });
        if (!client || client.disabled) return inactive();

        // Signing out ends the session, and the token with it.
        if (row.sessionId) {
          const session = await adapter.findOne<{ expiresAt: Date | string }>({
            model: "session",
            where: [{ field: "id", value: row.sessionId }],
          });
          if (!session || isPast(session.expiresAt)) return inactive();
        }

        const user = (await internalAdapter.findUserById(row.userId)) as
          | {
              id: string;
              email: string;
              name: string;
              role?: string | null;
              banned?: boolean | null;
              permissions?: string | null;
              vtopRegNo?: string | null;
            }
          | null;
        if (!user || user.banned) return inactive();

        try {
          // Also rejects tokens that are not bound to a key.
          await enforceDpopBinding({
            payload: { cnf: parseConfirmation(row.confirmation) } as never,
            authorization: { scheme: "DPoP", token },
            proofJwt: proof,
            method,
            url,
            replayStore: createDpopReplayStore(internalAdapter),
          });
        } catch (error) {
          if (isDpopBindingError(error)) return inactive();
          throw new APIError("INTERNAL_SERVER_ERROR", { message: "Could not check the proof" });
        }

        return ctx.json({
          active: true as const,
          user: {
            id: user.id,
            email: user.email,
            name: user.name,
            role: user.role ?? "user",
            permissions: user.permissions ?? null,
            vtopRegNo: user.vtopRegNo ?? null,
          },
        });
      }
    ),
  },
});
