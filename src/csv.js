/**
 * RFC 4180 CSV. Product titles routinely contain commas ("Cap, Black"),
 * quotes ("6\" Blade") and occasionally newlines, any of which corrupts the
 * file if written raw.
 */
export function escapeCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  const needsQuotes = /[",\r\n]/.test(text) || text !== text.trim();
  if (!needsQuotes) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

export function toCsv(rows, columns) {
  const lines = [columns.map(escapeCell).join(',')];
  for (const row of rows) {
    lines.push(columns.map((column) => escapeCell(row[column])).join(','));
  }
  // CRLF is what the spec says and what Excel expects.
  return `${lines.join('\r\n')}\r\n`;
}
