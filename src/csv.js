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

/**
 * Reads RFC 4180 CSV back into rows keyed by the header.
 *
 * Written by hand rather than split(',') because the files this reads are
 * Discord's own message exports, where the message text is quoted and
 * routinely contains commas, quotes and newlines — exactly the cases a naive
 * split gets wrong.
 */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let started = false;

  const endCell = () => {
    row.push(cell);
    cell = '';
    started = false;
  };
  const endRow = () => {
    endCell();
    // A trailing newline must not produce a phantom row.
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
      continue;
    }

    if (char === '"' && !started) {
      quoted = true;
      started = true;
    } else if (char === ',') {
      endCell();
    } else if (char === '\r') {
      // Swallowed; the \n that follows ends the row.
    } else if (char === '\n') {
      endRow();
    } else {
      cell += char;
      started = true;
    }
  }

  if (cell !== '' || row.length) endRow();

  const [header, ...body] = rows;
  if (!header) return [];
  return body.map((cells) =>
    Object.fromEntries(header.map((name, index) => [name, cells[index] ?? '']))
  );
}
