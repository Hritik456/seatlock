import { SignJWT, UnsecuredJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { SESSION_TTL_SECONDS, signSession, verifySession } from '@seatlock/core';

const secret = 'a'.repeat(32);
const key = new TextEncoder().encode(secret);

describe('session tokens', () => {
  it('round-trips the user id', async () => {
    const { token } = await signSession(42, secret);
    expect(await verifySession(token, secret)).toBe(42);
  });

  it('lasts 24 hours', async () => {
    const day = SESSION_TTL_SECONDS * 1000;
    const fresh = await signSession(1, secret, new Date(Date.now() - day + 60_000));
    const expired = await signSession(1, secret, new Date(Date.now() - day - 1000));
    expect(await verifySession(fresh.token, secret)).toBe(1);
    expect(await verifySession(expired.token, secret)).toBeNull();
  });

  it('rejects a tampered payload, a wrong secret and garbage', async () => {
    const { token } = await signSession(1, secret);
    const [header, , signature] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ sub: '2', exp: 9_999_999_999 })).toString('base64url');
    expect(await verifySession(`${header}.${forged}.${signature}`, secret)).toBeNull();
    expect(await verifySession(token, 'b'.repeat(32))).toBeNull();
    expect(await verifySession('garbage', secret)).toBeNull();
  });

  it('rejects any algorithm except HS256', async () => {
    const none = new UnsecuredJWT({}).setSubject('1').setExpirationTime('1h').encode();
    const hs512 = await new SignJWT().setProtectedHeader({ alg: 'HS512' }).setSubject('1').setExpirationTime('1h').sign(key);
    expect(await verifySession(none, secret)).toBeNull();
    expect(await verifySession(hs512, secret)).toBeNull();
  });

  it('rejects a token without an expiry or with a bad subject', async () => {
    const noExp = await new SignJWT().setProtectedHeader({ alg: 'HS256' }).setSubject('1').sign(key);
    const badSub = await new SignJWT().setProtectedHeader({ alg: 'HS256' }).setSubject('abc').setExpirationTime('1h').sign(key);
    expect(await verifySession(noExp, secret)).toBeNull();
    expect(await verifySession(badSub, secret)).toBeNull();
  });
});
