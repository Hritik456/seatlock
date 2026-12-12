import { describe, expect, it } from 'vitest';
import { assertSeedAllowed, parseCheckArgs, parseSeedArgs } from '../../lib/args.js';

describe('script arguments', () => {
  it('parses the seed options and fills in defaults', () => {
    expect(parseSeedArgs(['--seats', '10', '--users', '20', '--db', 'naive', '--reset'])).toEqual({
      eventId: 1,
      seats: 10,
      users: 20,
      db: 'naive',
      reset: true,
    });
    expect(parseSeedArgs([])).toMatchObject({ db: 'main', reset: false });
  });

  it.each([[['--seats', '0']], [['--seats', '1.5']], [['--users', 'abc']], [['--db', 'prod']], [['--nope']]])(
    'rejects %j',
    (argv) => {
      expect(() => parseSeedArgs(argv)).toThrow();
    },
  );

  it('rejects an unknown database for check-invariants', () => {
    expect(() => parseCheckArgs(['--db', 'other'])).toThrow(/--db/);
  });

  it.each(['production', '', undefined])('refuses to seed when APP_ENV is %j', (appEnv) => {
    expect(() => assertSeedAllowed(appEnv)).toThrow(/APP_ENV/);
  });
});
