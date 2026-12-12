import { HttpError } from '@seatlock/core';
import type { Pool, RowDataPacket } from '@seatlock/core';
import { Router } from 'express';
import { idParam } from '../params.js';

export function eventRoutes(pool: Pool): Router {
  const router = Router();

  async function findEvent(id: number): Promise<RowDataPacket> {
    const [rows] = await pool.execute<RowDataPacket[]>(
      'SELECT id, name, starts_at, sale_opens_at, max_per_user FROM events WHERE id = ?',
      [id],
    );
    if (!rows[0]) throw new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found');
    return rows[0];
  }

  router.get('/events/:id', async (req, res) => {
    const event = await findEvent(idParam.parse(req.params.id));
    res.json({
      id: event.id,
      name: event.name,
      startsAt: event.starts_at,
      saleOpensAt: event.sale_opens_at,
      maxPerUser: event.max_per_user,
    });
  });

  router.get('/events/:id/seats', async (req, res) => {
    const event = await findEvent(idParam.parse(req.params.id));
    const [seats] = await pool.execute<RowDataPacket[]>(
      'SELECT id, seat_no AS seatNo, price_paise AS pricePaise, status FROM seats WHERE event_id = ? ORDER BY id',
      [event.id],
    );
    res.json({ eventId: event.id, seats });
  });

  return router;
}
