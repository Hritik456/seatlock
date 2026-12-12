import type { Pool, RowDataPacket } from './db.js';
import { HttpError } from './errors.js';

export interface CachedEvent {
  maxPerUser: number;
  seatIds: ReadonlySet<number>;
  isSaleOpen(): boolean;
}

/**
 * Event data for validating a hold without a query per request. Otherwise every losing request would reach MySQL.
 * Seats never change after seeding, but the sale time and the limit can, so entries are reloaded after a while.
 */
export class EventCache {
  private readonly entries = new Map<number, { loadedAt: number; event: Promise<CachedEvent> }>();

  constructor(
    private readonly pool: Pool,
    private readonly maxAgeMs = 60_000,
  ) {}

  /** Requests that arrive during a load share it. */
  get(eventId: number): Promise<CachedEvent> {
    const entry = this.entries.get(eventId);
    if (entry && performance.now() - entry.loadedAt < this.maxAgeMs) return entry.event;

    const fresh = { loadedAt: performance.now(), event: this.load(eventId) };
    this.entries.set(eventId, fresh);
    fresh.event.catch(() => {
      if (this.entries.get(eventId) === fresh) this.entries.delete(eventId);
    });
    return fresh.event;
  }

  private async load(eventId: number): Promise<CachedEvent> {
    const [events] = await this.pool.query<RowDataPacket[]>(
      `SELECT max_per_user, TIMESTAMPDIFF(MICROSECOND, NOW(3), sale_opens_at) AS opens_in_us
         FROM events WHERE id = ?`,
      [eventId],
    );
    const event = events[0];
    if (!event) throw new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found');
    // The MySQL clock decides when the sale opens. Only the time since this load is measured here.
    const opensAt = performance.now() + Number(event.opens_in_us) / 1000;

    const [seats] = await this.pool.query<RowDataPacket[]>('SELECT id FROM seats WHERE event_id = ?', [eventId]);
    return {
      maxPerUser: Number(event.max_per_user),
      seatIds: new Set(seats.map((s) => Number(s.id))),
      isSaleOpen: () => performance.now() >= opensAt,
    };
  }
}
