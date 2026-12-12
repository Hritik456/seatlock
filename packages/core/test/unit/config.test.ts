import { describe, expect, it } from 'vitest';
import { loadConfig } from '@seatlock/core';

const base = {
  APP_ENV: 'development',
  SESSION_SECRET: 's'.repeat(32),
  DATABASE_URL: 'mysql://u:p@localhost/main',
  NAIVE_DATABASE_URL: 'mysql://u:p@localhost/naive',
};

describe('loadConfig', () => {
  it('refuses ENABLE_NAIVE=1 in production', () => {
    expect(() => loadConfig({ ...base, APP_ENV: 'production', ENABLE_NAIVE: '1' })).toThrow(/ENABLE_NAIVE.*production/);
  });

  it('allows production with naive off, and naive outside production', () => {
    expect(loadConfig({ ...base, APP_ENV: 'production' }).ENABLE_NAIVE).toBe(false);
    expect(loadConfig({ ...base, ENABLE_NAIVE: '1' }).ENABLE_NAIVE).toBe(true);
  });

  it('needs NAIVE_DATABASE_URL when naive is on', () => {
    expect(() => loadConfig({ ...base, ENABLE_NAIVE: '1', NAIVE_DATABASE_URL: '' })).toThrow(/NAIVE_DATABASE_URL/);
  });

  it('treats empty values as unset, so defaults apply', () => {
    expect(loadConfig({ ...base, NAIVE_DELAY_MS: '', PORT: '' })).toMatchObject({ NAIVE_DELAY_MS: 20, PORT: 3000 });
    expect(loadConfig({ ...base, NAIVE_DELAY_MS: '0' }).NAIVE_DELAY_MS).toBe(0);
  });

  it('requires APP_ENV', () => {
    expect(() => loadConfig({ ...base, APP_ENV: '' })).toThrow(/APP_ENV/);
  });

  it('never prints a rejected value', () => {
    expect(() => loadConfig({ ...base, SESSION_SECRET: 'too-short' })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('too-short') }),
    );
  });
});
