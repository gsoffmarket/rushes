// Owner sign-in with OpenID Connect (authorization code + PKCE, state and
// nonce checked by openid-client), then a server-side session. Exactly one
// identity may sign in: the configured issuer and subject. Anyone else is
// refused with the same generic message.
//
// In demo mode there is no sign-in: every visitor works in the one demo
// installation, whose productions use only the demo corpus and whose actions
// are rate-limited and capped by the demo budget.

import { createHash, randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import * as oidc from "openid-client";
import { db } from "./db";
import { env } from "./env";

const COOKIE = "__Host-rushes_session";
const IDLE_MS = 2 * 3600_000;
const ABSOLUTE_MS = 12 * 3600_000;
const AUTH_REQUEST_MS = 10 * 60_000;

let discovered: Promise<oidc.Configuration> | undefined;

function configuration(): Promise<oidc.Configuration> {
  const settings = env();
  if (!settings.OIDC_ISSUER || !settings.OIDC_CLIENT_ID || !settings.OIDC_CLIENT_SECRET) {
    throw new Error("owner sign-in needs OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET");
  }
  discovered ??= oidc.discovery(
    new URL(settings.OIDC_ISSUER),
    settings.OIDC_CLIENT_ID,
    settings.OIDC_CLIENT_SECRET,
  );
  return discovered;
}

function callbackUrl(): string {
  return new URL("/auth/callback", env().APP_BASE_URL).toString();
}

export async function beginSignIn(): Promise<string> {
  const config = await configuration();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const codeVerifier = oidc.randomPKCECodeVerifier();
  await db().query("DELETE FROM auth_requests WHERE created_at < now() - interval '10 minutes'");
  await db().query("INSERT INTO auth_requests (state, nonce, code_verifier) VALUES ($1, $2, $3)", [
    state,
    nonce,
    codeVerifier,
  ]);
  return oidc
    .buildAuthorizationUrl(config, {
      redirect_uri: callbackUrl(),
      scope: "openid",
      state,
      nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
      code_challenge_method: "S256",
    })
    .toString();
}

export class SignInRefused extends Error {}

export async function completeSignIn(currentUrl: URL): Promise<void> {
  const state = currentUrl.searchParams.get("state") ?? "";
  const { rows } = await db().query<{ nonce: string; code_verifier: string; created_at: Date }>(
    "DELETE FROM auth_requests WHERE state = $1 RETURNING nonce, code_verifier, created_at",
    [state],
  );
  const request = rows[0];
  if (!request || Date.now() - request.created_at.getTime() > AUTH_REQUEST_MS)
    throw new SignInRefused("sign-in request expired");
  const config = await configuration();
  const callback = new URL(callbackUrl());
  callback.search = currentUrl.search;
  const tokens = await oidc.authorizationCodeGrant(config, callback, {
    pkceCodeVerifier: request.code_verifier,
    expectedState: state,
    expectedNonce: request.nonce,
  });
  const claims = tokens.claims();
  const settings = env();
  if (
    !claims ||
    claims.iss !== config.serverMetadata().issuer ||
    claims.sub !== settings.OWNER_SUBJECT
  ) {
    throw new SignInRefused("this account cannot sign in to this installation");
  }
  const { rows: installation } = await db().query<{ id: string }>(
    `INSERT INTO installations (mode, owner_issuer, owner_subject) VALUES ('owner', $1, $2)
     ON CONFLICT (owner_issuer, owner_subject) DO UPDATE SET mode = 'owner' RETURNING id`,
    [claims.iss, claims.sub],
  );
  const sessionId = randomBytes(32).toString("base64url");
  await db().query(
    "INSERT INTO sessions (id_hash, installation_id, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3::double precision / 1000))",
    [hash(sessionId), installation[0]?.id, ABSOLUTE_MS],
  );
  (await cookies()).set(COOKIE, sessionId, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: ABSOLUTE_MS / 1000,
  });
}

export interface Viewer {
  readonly installationId: string;
  readonly mode: "owner" | "demo";
}

// viewer returns who is asking, or null when an owner installation has no
// valid session. Idle and absolute limits are checked on the server.
export async function viewer(): Promise<Viewer | null> {
  if (env().APP_MODE === "demo") return { installationId: await demoInstallation(), mode: "demo" };
  const sessionId = (await cookies()).get(COOKIE)?.value;
  if (!sessionId) return null;
  const { rows } = await db().query<{ installation_id: string }>(
    `UPDATE sessions SET last_seen_at = now()
     WHERE id_hash = $1 AND revoked_at IS NULL AND expires_at > now()
       AND last_seen_at > now() - make_interval(secs => $2::double precision / 1000)
     RETURNING installation_id`,
    [hash(sessionId), IDLE_MS],
  );
  return rows[0] ? { installationId: rows[0].installation_id, mode: "owner" } : null;
}

export async function signOut(): Promise<void> {
  const jar = await cookies();
  const sessionId = jar.get(COOKIE)?.value;
  if (sessionId)
    await db().query("UPDATE sessions SET revoked_at = now() WHERE id_hash = $1", [
      hash(sessionId),
    ]);
  jar.delete(COOKIE);
}

let demoId: string | undefined;

async function demoInstallation(): Promise<string> {
  if (demoId) return demoId;
  const existing = await db().query<{ id: string }>(
    "SELECT id FROM installations WHERE mode = 'demo' ORDER BY created_at LIMIT 1",
  );
  demoId =
    existing.rows[0]?.id ??
    (
      await db().query<{ id: string }>(
        "INSERT INTO installations (mode) VALUES ('demo') RETURNING id",
      )
    ).rows[0]?.id;
  if (!demoId) throw new Error("could not create the demo installation");
  return demoId;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
