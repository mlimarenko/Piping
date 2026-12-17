import type { Terminal } from "@xterm/xterm";

export interface NativeRunChunk {
  sequence: number;
  bytes: Uint8Array;
}

export function findConsoleText(terminal: Terminal, query: string, startRow: number): number | null {
  if (!query) return null;
  const buffer = terminal.buffer.active;
  for (let step = 0; step < buffer.length; step++) {
    const row = (startRow + step) % buffer.length;
    const line = buffer.getLine(row);
    if (!line || (row > 0 && line.isWrapped)) continue;
    let text = "";
    const positions: { row: number; column: number; width: number }[] = [];
    for (let current = row; current < buffer.length; current++) {
      const segment = buffer.getLine(current);
      if (!segment || (current > row && !segment.isWrapped)) break;
      for (let col = 0; col < segment.length; col++) {
        const cell = segment.getCell(col);
        if (!cell || cell.getWidth() === 0) continue;
        const chars = cell.getChars() || " ";
        const position = { row: current, column: col, width: cell.getWidth() };
        for (let i = 0; i < chars.length; i++) positions.push(position);
        text += chars;
      }
    }
    const index = text.indexOf(query);
    if (index < 0) continue;
    const start = positions[index];
    const end = positions[index + query.length - 1];
    if (!start || !end) continue;
    terminal.select(start.column, start.row, (end.row - start.row) * terminal.cols + end.column - start.column + end.width);
    terminal.scrollToLine(start.row);
    return row;
  }
  return null;
}
