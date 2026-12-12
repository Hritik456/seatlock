import { z } from 'zod';

const flag = z.enum(['0', '1']).default('0').transform((v) => v === '1');
const mysqlUrl = z.string().regex(/^mysql:\/\//, 'must start with mysql://');
const redisUrlSchema = z.string().regex(/^rediss?:\/\//, 'must start with redis://');
const poolSize = z.coerce.number().int().min(1).max(500);

const configSchema = z
  .object({
    APP_ENV: z.enum(['development', 'test', 'production']),
    PORT: z.coerce.number().int().min(0).max(65535).default(3000),
    SESSION_SECRET: z.string().min(32, 'must be at least 32 characters'),
    DATABASE_URL: mysqlUrl,
    DB_POOL_SIZE: poolSize.default(50),
    REDIS_URL: redisUrlSchema,
    HOLD_TTL_SECONDS: z.coerce.number().int().min(1).max(3600).default(300),
    ENABLE_NAIVE: flag,
    NAIVE_DATABASE_URL: mysqlUrl.optional(),
    NAIVE_DELAY_MS: z.coerce.number().int().min(0).max(5000).default(20),
  })
  .superRefine((c, ctx) => {
    if (!c.ENABLE_NAIVE) return;
    if (c.APP_ENV === 'production') {
      ctx.addIssue({ code: 'custom', path: ['ENABLE_NAIVE'], message: 'must not be 1 when APP_ENV=production' });
    }
    if (!c.NAIVE_DATABASE_URL) {
      ctx.addIssue({ code: 'custom', path: ['NAIVE_DATABASE_URL'], message: 'is required when ENABLE_NAIVE=1' });
    }
  });

// All pools together must stay under MySQL's max_connections. See "Connection budget" in docs/specs.md.
const workerConfigSchema = z.object({
  DATABASE_URL: mysqlUrl,
  DB_POOL_SIZE: poolSize.default(5),
  REDIS_URL: redisUrlSchema,
});

export type Config = z.infer<typeof configSchema>;
export type WorkerConfig = z.infer<typeof workerConfigSchema>;
export type Env = Record<string, string | undefined>;
export type DbTarget = 'main' | 'naive';

/** Errors name the variable but never print its value. */
function parseEnv<T>(schema: z.ZodType<T>, env: Env): T {
  // `NAME=` in a .env file means "not set", so defaults still apply.
  const present = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const result = schema.safeParse(present);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  return result.data;
}

export const loadConfig = (env: Env): Config => parseEnv(configSchema, env);
export const loadWorkerConfig = (env: Env): WorkerConfig => parseEnv(workerConfigSchema, env);

/** The Redis URL for scripts, which don't load the whole config. */
export function redisUrl(env: Env): string {
  if (!env.REDIS_URL) throw new Error('REDIS_URL is not set');
  return env.REDIS_URL;
}

/** The database URL for a script's `--db` option. */
export function databaseUrlFor(target: DbTarget, env: Env): string {
  const name = target === 'main' ? 'DATABASE_URL' : 'NAIVE_DATABASE_URL';
  const url = env[name];
  if (!url) throw new Error(`${name} is not set`);
  return url;
}
