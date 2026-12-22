import { betterAuth } from "better-auth";
import { admin as adminPlugin, jwt } from "better-auth/plugins";
import { adminAc, defaultRoles, userAc } from "better-auth/plugins/admin/access";
import { oauthProvider, oauthDeviceAuthorization } from "@better-auth/oauth-provider";
import type { AuthEnv } from "./env";
import { tokenVerify } from "./plugins/token-verify";
import { vtopLink } from "./plugins/vtop-link";

export function createAuth(env: AuthEnv, databaseOverride?: unknown) {
  const trustedOrigins = [
    env.BETTER_AUTH_URL,
    ...(env.TRUSTED_ORIGINS?.split(",").map((s) => s.trim()).filter(Boolean) ?? []),
  ];

  return betterAuth({
    appName: "Amaze ID",
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins,

    // D1 binding on Cloudflare Workers (better-auth ≥1.5 auto-detects it).
    // Tests and the schema generator pass an override instead.
    database: (databaseOverride ?? env.DB) as never,

    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      // No email provider is wired up yet (no Resend/SMTP in the stack).
      // Turn this on once `sendVerificationEmail` is configured.
      requireEmailVerification: false,
    },

    user: {
      additionalFields: {
        /** VTOP reg number, mirrored from the linked `vtop` account row. Server-set only. */
        vtopRegNo: {
          type: "string",
          required: false,
          input: false,
        },
        /**
         * Granular admin permissions, comma-separated section keys
         * (see amazecc-api-hono src/lib/permissions.ts). Superadmins ignore it.
         * Server-set only (managed through /api/admin/users/*, D1 writes).
         */
        permissions: {
          type: "string",
          required: false,
          input: false,
        },
      },
    },

    session: {
      // 30-day rolling sessions; refreshed on activity (updateAge).
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
    },

    rateLimit: {
      // better-auth rate limits persist in D1 by design. Tests hammer the same
      // endpoints in rapid succession, so they would observe order-dependent
      // 429s - disable here (vitest sets NODE_ENV=test), never in production.
      enabled: process.env.NODE_ENV !== "test",
      storage: "database",
      // Called by our own API servers, so every student shares a few IPs. Needs a
      // live token plus its signed proof, so there is nothing to brute-force.
      customRules: { "/token/verify": false },
    },

    advanced: {
      ipAddress: {
        // Cloudflare sets cf-connecting-ip and strips client-supplied values.
        ipAddressHeaders: ["cf-connecting-ip"],
      },
      // Local dev only: this machine's network filter intermittently rewrites
      // the Origin header of requests to localhost (see README). Never set in
      // production — .dev.vars is gitignored and never deployed.
      ...(env.DISABLE_ORIGIN_CHECK === "true" ? { disableOriginCheck: true } : {}),
    },

    plugins: [
      // JWT signs with the same key the OAuth provider issues token JWTs with.
      jwt({ disableSettingJwtHeader: true }),
      oauthProvider({
        loginPage: "/sign-in",
        consentPage: "/consent",
        allowDynamicClientRegistration: false,
        // Only admins/superadmins may register/manage OAuth clients. Without
        // this, any authenticated session could register a new client.
        clientPrivileges: async ({ user }) => {
          const role = (user as { role?: string } | undefined)?.role;
          return role === "admin" || role === "superadmin";
        },
        // Allow plain-HTTP redirect URIs ONLY on literal loopback hosts, for
        // local development of the client apps. Everything else stays strict.
        allowInsecureRedirectUri: (url) =>
          url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]"),
        // Amaze ID RBAC claims ride in userinfo so any first-party OIDC client
        // can gate its UI without a second round-trip (Entra-style roles claim).
        // Reserved ID-token claim names are stripped by the provider, so these
        // only attach to userinfo - apps must call /userinfo for fresh values.
        customUserInfoClaims: async ({ user }) => {
          const u = user as { role?: string | null; permissions?: string | null };
          return {
            role: u.role ?? "user",
            permissions: typeof u.permissions === "string" ? u.permissions : null,
          };
        },
      }),
      // RFC 8628 device authorization grant, wired into the provider's shared
      // issuance: registered OAuth clients poll /oauth2/token with
      // grant_type=urn:ietf:params:oauth:grant-type:device_code and receive
      // first-class OAuth token sets (scoped, audience-bound, introspectable,
      // with optional refresh). Discovery advertises device_authorization_endpoint.
      oauthDeviceAuthorization({
        verificationUri: `${env.BETTER_AUTH_URL}/device`,
      }),
      // Role hierarchy: `superadmin` > `admin` (granular permissions) > `user`.
      // The admin plugin requires every adminRole to exist in `roles` —
      // reuse the stock `adminAc` so superadmins get full admin-plugin rights.
      adminPlugin({
        defaultRole: "user",
        adminRoles: ["superadmin"],
        roles: {
          ...defaultRoles,
          superadmin: adminAc,
        },
      }),
      vtopLink(env),
      tokenVerify(),
    ],
  });
}

export type AmazeAuth = ReturnType<typeof createAuth>;
