export function utcIsoTimestamp(column: 'offers.drop_opens_at' | 'offers.drop_ends_at' | 'reservations.expires_at' | 'orders.purchased_at' | 'gift_claims.expires_at' | 'events.received_at') {
  const timestamp = `(${column} AT TIME ZONE 'UTC')`;
  const year = `EXTRACT(YEAR FROM ${timestamp})`;
  // PostgreSQL uses 1 BC before 1 AD. ISO 8601 represents 1 BC as year zero.
  const isoYear = `(CASE WHEN ${year} < 0 THEN ${year} + 1 ELSE ${year} END)`;
  return `
    CASE
      WHEN ${isoYear} BETWEEN 0 AND 9999 THEN lpad(${isoYear}::text, 4, '0')
      WHEN ${isoYear} < 0 THEN '-' || lpad(abs(${isoYear})::text, 6, '0')
      ELSE '+' || lpad(${isoYear}::text, 6, '0')
    END || to_char(${timestamp}, '-MM-DD"T"HH24:MI:SS.US"Z"')
  `;
}
