import { SignJWT, jwtVerify } from 'jose';

export const SESSION_TTL_SECONDS = 24 * 60 * 60;

const encodeSecret = (secret: string) => new TextEncoder().encode(secret);

export interface IssuedSession {
  token: string;
  expiresAt: Date;
}

export async function signSession(userId: number, secret: string, now = new Date()): Promise<IssuedSession> {
  const issuedAt = Math.floor(now.getTime() / 1000);
  const expiresAt = issuedAt + SESSION_TTL_SECONDS;
  const token = await new SignJWT()
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(String(userId))
    .setIssuedAt(issuedAt)
    .setExpirationTime(expiresAt)
    .sign(encodeSecret(secret));
  return { token, expiresAt: new Date(expiresAt * 1000) };
}

/** Returns the user id, or null for any token that is malformed, tampered with, expired or not HS256. */
export async function verifySession(token: string, secret: string): Promise<number | null> {
  try {
    const { payload } = await jwtVerify(token, encodeSecret(secret), {
      algorithms: ['HS256'],
      requiredClaims: ['sub', 'exp'],
    });
    const userId = Number(payload.sub);
    return Number.isSafeInteger(userId) && userId > 0 ? userId : null;
  } catch {
    return null;
  }
}
