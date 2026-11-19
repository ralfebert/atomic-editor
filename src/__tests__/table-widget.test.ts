import { describe, expect, it } from 'vitest';
import {
  cellRanges,
  serializeTable,
  splitRowCells,
} from '../table-widget';

// Reconstruct a model from serialized markdown the same way the widget
// does: split the header (line 0) and body rows (line 2+), skipping the
// delimiter line (line 1). Exercises serializeTable + splitRowCells
// together — the two functions that own the markdown round-trip.
function roundTrip(md: string): { header: string[]; rows: string[][] } {
  const lines = md.split('\n');
  return {
    header: splitRowCells(lines[0]),
    rows: lines.slice(2).map(splitRowCells),
  };
}

describe('splitRowCells', () => {
  it('strips the outer pipes and trims each cell', () => {
    expect(splitRowCells('| a | b | c |')).toEqual(['a', 'b', 'c']);
  });

  it('preserves empty cells (lezer emits no TableCell node for them)', () => {
    // The empty-column regression: a node-based count drops the blank.
    expect(splitRowCells('| a |  | b |')).toEqual(['a', '', 'b']);
    expect(splitRowCells('|  |  |  |')).toEqual(['', '', '']);
  });

  it('does not split on an escaped pipe', () => {
    expect(splitRowCells('| x\\|y | z |')).toEqual(['x\\|y', 'z']);
  });

  it('tolerates missing outer pipes', () => {
    expect(splitRowCells('a | b')).toEqual(['a', 'b']);
  });

  it('keeps an escaped pipe at the end of the row in the cell', () => {
    expect(splitRowCells('| a | b\\|')).toEqual(['a', 'b\\|']);
  });
});

describe('cellRanges', () => {
  it('are the trimmed contents, offset by the line start', () => {
    const line = '|  **a** | x\\|y |';
    const ranges = cellRanges(line, 100);
    expect(ranges.map(({ from, to }) => line.slice(from - 100, to - 100))).toEqual(['**a**', 'x\\|y']);
    expect(ranges[0].from).toBe(103);
  });

  it('put an empty cell after its first space', () => {
    expect(cellRanges('| a |   | b |')).toEqual([
      { from: 2, to: 3 },
      { from: 6, to: 6 },
      { from: 10, to: 11 },
    ]);
    expect(cellRanges('|a||')).toEqual([
      { from: 1, to: 2 },
      { from: 3, to: 3 },
    ]);
  });
});

describe('serializeTable alignment', () => {
  it('writes the alignment of the columns into the delimiter row', () => {
    const md = serializeTable({ header: ['a', 'b', 'c', 'd'], rows: [], align: ['left', 'center', 'right', null] });
    expect(md.split('\n')[1]).toBe('| :--- | :---: | ---: | --- |');
  });
});

describe('serializeTable', () => {
  it('emits a header, delimiter, and one line per row, padded to width', () => {
    const md = serializeTable({
      header: ['Name', 'Age'],
      rows: [['Alice', '30'], ['Bob']], // short row → padded
    });
    expect(md.split('\n')).toEqual([
      '| Name | Age |',
      '| --- | --- |',
      '| Alice | 30 |',
      '| Bob |  |',
    ]);
  });

  it('escapes a literal pipe so it cannot split the row', () => {
    const md = serializeTable({ header: ['a', 'b'], rows: [['x|y', 'z']] });
    const rowLine = md.split('\n')[2];
    expect(rowLine).toBe('| x\\|y | z |');
    // The escaped pipe must round-trip back into a single cell.
    expect(splitRowCells(rowLine)).toHaveLength(2);
  });

  it('does not double-escape an already-escaped pipe', () => {
    const md = serializeTable({ header: ['a'], rows: [['x\\|y']] });
    expect(md.split('\n')[2]).toBe('| x\\|y |');
  });

  it('flattens newlines (cells are single-line)', () => {
    const md = serializeTable({ header: ['a'], rows: [['one\ntwo']] });
    expect(md.split('\n')[2]).toBe('| one two |');
  });
});

describe('serialize → split round-trip', () => {
  it('preserves plain content exactly', () => {
    const model = { header: ['Name', 'Age'], rows: [['Alice', '30'], ['Bob', '']] };
    expect(roundTrip(serializeTable(model))).toEqual(model);
  });

  it('preserves blank columns through the round-trip', () => {
    const model = { header: ['a', '', 'b'], rows: [['1', '', '2']] };
    expect(roundTrip(serializeTable(model))).toEqual(model);
  });

  it('keeps a piped cell intact (no column corruption)', () => {
    const model = { header: ['a', 'b'], rows: [['x|y', 'z']] };
    const back = roundTrip(serializeTable(model));
    expect(back.header).toEqual(['a', 'b']);
    expect(back.rows[0]).toHaveLength(2); // not split into 3
    expect(back.rows[0][0]).toContain('|');
  });
});
