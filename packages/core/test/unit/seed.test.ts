import { describe, expect, it } from 'vitest';
import { buildSeats, rowLabel } from '@seatlock/core';

describe('seed data', () => {
  it('labels rows like a spreadsheet', () => {
    expect([0, 25, 26, 51, 52, 701, 702].map(rowLabel)).toEqual(['A', 'Z', 'AA', 'AZ', 'BA', 'ZZ', 'AAA']);
  });

  it('gives every seat a unique id and number, and a whole-paise price', () => {
    const seats = buildSeats(5000);
    expect(new Set(seats.map((s) => s.id)).size).toBe(5000);
    expect(new Set(seats.map((s) => s.seatNo)).size).toBe(5000);
    expect(seats.every((s) => Number.isInteger(s.pricePaise) && s.pricePaise > 0)).toBe(true);
    expect(seats[0]).toMatchObject({ id: 1, seatNo: 'A1' });
  });
});
