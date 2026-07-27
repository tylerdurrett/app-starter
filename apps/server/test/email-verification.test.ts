import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTestServer, signUp } from './helpers.js';

// Vitest does not run the suite with --expose-gc, so opt in here instead of
// making every server test pay for the flag.
setFlagsFromString('--expose-gc');
const forceGarbageCollection = runInNewContext('gc') as () => void;

const sendEmailMock = vi.fn(async () => {});
vi.mock('../src/email/send.js', () => ({ sendEmail: sendEmailMock }));

const ENV_KEYS = [
  'NODE_ENV',
  'AUTH_REQUIRE_EMAIL_VERIFICATION',
  'BETTER_AUTH_URL',
  'CORS_ORIGIN',
  'MCP_CANONICAL_URL',
  'BETTER_AUTH_SECRET',
  'CREDENTIAL_ENCRYPTION_KEY',
] as const;

const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]])) as Record<
  (typeof ENV_KEYS)[number],
  string | undefined
>;

async function buildApp(authRequireEmailVerification: 'true' | 'false') {
  process.env.NODE_ENV = 'test';
  process.env.AUTH_REQUIRE_EMAIL_VERIFICATION = authRequireEmailVerification;
  process.env.BETTER_AUTH_URL = 'http://localhost:5100';
  process.env.CORS_ORIGIN = 'http://localhost:5200';
  process.env.MCP_CANONICAL_URL = 'http://localhost:5100/mcp';
  process.env.BETTER_AUTH_SECRET = '0123456789abcdef0123456789abcdef';
  process.env.CREDENTIAL_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  vi.resetModules();
  const app = await createTestServer({ loadServer: () => import('../src/index.js') });
  await app.ready();
  return app;
}

describe('email verification configuration', () => {
  afterEach(async () => {
    sendEmailMock.mockClear();
    for (const key of ENV_KEYS) {
      const original = originalEnv[key];
      if (original === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original;
      }
    }
    vi.resetModules();
  });

  it('keeps sign-up immediate when verification is disabled', async () => {
    const app = await buildApp('false');

    const { statusCode, body } = await signUp(
      app,
      `verification-disabled-${Date.now()}@example.com`,
      'Verification Disabled',
    );

    expect(statusCode).toBe(200);
    expect(body.token).toBeDefined();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('sends a verification email without logging the token when verification is enabled', async () => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const app = await buildApp('true');

    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-up/email',
      headers: { 'content-type': 'application/json' },
      payload: {
        email: `verification-enabled-${Date.now()}@example.com`,
        password: 'password123',
        name: 'Verification Enabled',
      },
    });

    // Assert the status before touching the body. Parsing first turns any
    // non-200 into "Unexpected end of JSON input" and hides the real status.
    expect(response.statusCode, `sign-up body: ${JSON.stringify(response.body)}`).toBe(200);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);

    const sent = sendEmailMock.mock.calls.at(-1)?.[0] as
      | { to: string; subject: string; html: string; text: string }
      | undefined;
    expect(sent).toBeDefined();
    expect(sent?.subject).toBe('Verify your email');
    expect(sent?.html).toContain('Verify email');
    expect(sent?.text).toContain('Welcome to App Starter');
    expect(consoleLog).not.toHaveBeenCalled();

    consoleLog.mockRestore();
  });

  // Regression: Better Auth's sign-up route reads the body through
  // `request.clone()` and then clones `ctx.request` a second time to hand to
  // sendVerificationEmail. undici implements clone() by tee-ing the body and
  // registering the branch the ORIGINAL keeps in a FinalizationRegistry keyed
  // on the clone, so collecting the first clone cancels the live request body
  // and the second clone throws "TypeError: unusable" -> 500 with an empty
  // body. Only the verification-enabled path clones twice, which is why this
  // never bit the disabled path. Forcing GC during the request makes the
  // formerly-intermittent failure deterministic.
  it("survives garbage collection of Better Auth's internal request clone", async () => {
    const app = await buildApp('true');

    let collecting = true;
    const collectRepeatedly = () => {
      if (!collecting) return;
      forceGarbageCollection();
      setImmediate(collectRepeatedly);
    };
    setImmediate(collectRepeatedly);

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/sign-up/email',
        headers: { 'content-type': 'application/json' },
        payload: {
          email: `verification-gc-${Date.now()}@example.com`,
          password: 'password123',
          name: 'Verification Gc',
        },
      });

      expect(response.statusCode, `sign-up body: ${JSON.stringify(response.body)}`).toBe(200);
    } finally {
      collecting = false;
    }
  });
});
