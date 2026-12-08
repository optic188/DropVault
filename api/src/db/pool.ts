import { Pool } from 'pg';

export function createPool(connectionString: string): Pool {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  pool.on('error', error => console.error('Idle PostgreSQL connection failed:', error.message));
  return pool;
}
