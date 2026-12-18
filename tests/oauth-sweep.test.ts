/**
 * sweepExpired: expired codes, tokens and sessions go; dead grants and
 * unused clients follow the retention ages from secrets.ts.
 */
import { describe, expect, it } from "bun:test";
import {
  createSessionRecord,
  getOAuthAccessToken,
  getOAuthClient,
  getOAuthGrant,
  getOAuthRefreshToken,
  getSessionByTokenHash,
} from "../src/db/repository";
import { hashSecret } from "../src/oauth/secrets";
import { sweepExpired } from "../src/oauth/sweep";
import {
  START,
  connect,
  createOAuthTestApp,
  registerClient,
  useTestHooks,
} from "./helpers/oauth-fixtures";

const { databases } = useTestHooks();

const DAY = 86400 * 1000;

describe("sweepExpired", () => {
  it("keeps live state", async () => {
    const t = createOAuthTestApp(databases);
    const { client, grantId, tokens } = await connect(t);
    sweepExpired(t.db, START + 1000);
    expect(getOAuthGrant(t.db, grantId)).not.toBeNull();
    expect(getOAuthClient(t.db, client.clientId)).not.toBeNull();
    expect(
      getOAuthAccessToken(t.db, hashSecret(tokens.access_token)),
    ).not.toBeNull();
  });

  it("deletes expired tokens, then the dead grant, then the unused client", async () => {
    const t = createOAuthTestApp(databases);
    const { client, grantId, tokens } = await connect(t);
    sweepExpired(t.db, START + 2 * 3600 * 1000);
    expect(
      getOAuthAccessToken(t.db, hashSecret(tokens.access_token)),
    ).toBeNull();
    expect(
      getOAuthRefreshToken(t.db, hashSecret(tokens.refresh_token)),
    ).not.toBeNull();

    sweepExpired(t.db, START + 31 * DAY);
    expect(
      getOAuthRefreshToken(t.db, hashSecret(tokens.refresh_token)),
    ).toBeNull();
    expect(getOAuthGrant(t.db, grantId)).toBeNull();
    // Last granted at START; kept until 30 days after.
    expect(getOAuthClient(t.db, client.clientId)).toBeNull();
  });

  it("deletes a never-granted client after a day", async () => {
    const t = createOAuthTestApp(databases);
    const client = await registerClient(t.app);
    sweepExpired(t.db, START + DAY - 1000);
    expect(getOAuthClient(t.db, client.clientId)).not.toBeNull();
    sweepExpired(t.db, START + DAY);
    expect(getOAuthClient(t.db, client.clientId)).toBeNull();
  });

  it("deletes expired sessions", () => {
    const t = createOAuthTestApp(databases);
    createSessionRecord(t.db, {
      tokenHash: "old",
      userId: t.aliceId,
      csrfToken: "c",
      createdAt: new Date(START).toISOString(),
      expiresAt: new Date(START + DAY).toISOString(),
    });
    createSessionRecord(t.db, {
      tokenHash: "new",
      userId: t.aliceId,
      csrfToken: "c",
      createdAt: new Date(START).toISOString(),
      expiresAt: new Date(START + 3 * DAY).toISOString(),
    });
    sweepExpired(t.db, START + 2 * DAY);
    expect(getSessionByTokenHash(t.db, "old")).toBeNull();
    expect(getSessionByTokenHash(t.db, "new")).not.toBeNull();
  });
});
