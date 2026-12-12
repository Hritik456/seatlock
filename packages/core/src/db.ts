import mysql from 'mysql2/promise';
import type { Pool } from 'mysql2/promise';

export type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

/** All times are stored and read as UTC. */
export function createPool(url: string, size: number): Pool {
  return mysql.createPool({ uri: url, connectionLimit: size, timezone: 'Z' });
}
