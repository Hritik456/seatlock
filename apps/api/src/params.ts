import { z } from 'zod';

export const idParam = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
