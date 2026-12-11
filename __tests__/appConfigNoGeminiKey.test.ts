/**
 * Regression guard: a Gemini API key used to be put in app.config.js
 * `extra`, which ships inside every APK/AAB. Someone pulled it out and
 * used it, and Google suspended the balancesheet-android Cloud project
 * for "hijacked resources" (Nov 30 and Dec 9, 2026). Gemini now goes
 * through workers/web-api, which holds the key server-side. This test
 * fails if a Gemini/Google key ever lands in the app config again.
 */
describe('app.config.js keeps paid-API keys off the device', () => {
  const ENV_KEYS = ['GEMINI_API_KEY', 'WEB_API_BASE'] as const;
  let originalEnv: Record<string, string | undefined>;

  beforeEach(() => {
    originalEnv = {};
    for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
    jest.resetModules();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  it('does not copy GEMINI_API_KEY into extra, even when the env var is set', () => {
    process.env.GEMINI_API_KEY = 'AIzaFAKE-should-never-ship-0000000000000';
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const configFn = require('../app.config.js');
    const { extra } = configFn({ config: {} });

    expect(extra.geminiApiKey).toBeUndefined();
    expect(JSON.stringify(extra)).not.toContain('AIzaFAKE');
    // No Google API key of any kind in the shipped config.
    expect(JSON.stringify(extra)).not.toMatch(/AIza[0-9A-Za-z_-]{20,}/);
  });

  it('points the app at the web-api server by default', () => {
    delete process.env.WEB_API_BASE;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const configFn = require('../app.config.js');
    const { extra } = configFn({ config: {} });

    expect(extra.webApiBase).toMatch(/^https:\/\//);
  });
});
