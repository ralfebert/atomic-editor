import { redo, undo } from '@codemirror/commands';
import { ensureSyntaxTree, language, syntaxTree } from '@codemirror/language';
import {
  Annotation,
  ChangeSet,
  EditorSelection,
  EditorState,
  Facet,
  Prec,
  StateField,
  Transaction,
  type ChangeSpec,
  type Extension,
  type Range,
  type TransactionSpec,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  keymap,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import type { MarkdownParser } from '@lezer/markdown';
import { linkIconHitTarget } from './inline-preview';
import { readOnlyFacet } from './read-only';
import { treeGrowthEffect, treeProgressPlugin } from './tree-progress';
import {
  findWikiLinksInLine,
  openWikiLinkFromEvent,
  resolvedWikiLinkTargets,
  wikiLinkElement,
  type ParsedWikiLink,
} from './wiki-links';

// GFM tables as a block widget with full inline markdown in the cells.
//
// The Table node's source range is replaced by an HTML `<table>`. A cell
// shows its markdown rendered from the editor's own parser, the way the
// live preview shows an inactive line: marks, links, autolinks, code,
// escapes, wiki links and image embeds (`renderCellContent`).
//
// Clicking a cell (or moving into it with Tab, Enter or the arrow keys)
// edits it in an editor of its own, nested in the cell: an EditorView
// whose document is the cell's source text, with the same language,
// live preview and wiki links as the main editor (`TablesConfig.
// cellExtensions`). Its changes go into the main document right away,
// shifted to the cell's position; changes of the main document in the
// cell from elsewhere (undo, a reload) go back into it. Undo and redo in
// the cell run the main editor's history. A typed or pasted `|` is
// escaped, line breaks become spaces, so the row stays intact.
//
// The widget's DOM survives edits as long as the table's shape stays the
// same (`updateDOM`), which keeps the cell editor alive while typing.
// Adding or removing rows and columns (Tab past the last cell, the
// context menu) rebuilds the table.

// ---- model / parse / serialize --------------------------------------

type Alignment = 'left' | 'center' | 'right' | null;

interface TableModel {
  header: string[];
  rows: string[][];
  /** Per column, from the delimiter row. */
  align?: Alignment[];
}

/**
 * The source range of each cell's content in a row line: trimmed, without
 * the pipes; an empty cell is an empty range after its first space. A
 * backslash escapes the next character (`\|` is a pipe in the cell).
 */
export function cellRanges(line: string, lineFrom = 0): { from: number; to: number }[] {
  let start = line.length - line.trimStart().length;
  let end = line.trimEnd().length;
  if (line[start] === '|') start++;
  if (end > start && line[end - 1] === '|' && line[end - 2] !== '\\') end--;

  const ranges: { from: number; to: number }[] = [];
  let cellStart = start;
  for (let i = start; ; i++) {
    if (i < end && line[i] === '\\') {
      i++;
      continue;
    }
    if (i >= end || line[i] === '|') {
      const cellEnd = Math.min(i, end);
      let from = cellStart;
      let to = cellEnd;
      while (from < to && /\s/.test(line[from])) from++;
      while (to > from && /\s/.test(line[to - 1])) to--;
      if (from === to) from = to = Math.min(cellStart + (line[cellStart] === ' ' ? 1 : 0), cellEnd);
      ranges.push({ from: lineFrom + from, to: lineFrom + to });
      if (i >= end) break;
      cellStart = i + 1;
    }
  }
  return ranges;
}

export function splitRowCells(line: string): string[] {
  return cellRanges(line).map(({ from, to }) => line.slice(from, to));
}

function alignment(delimiter: string): Alignment {
  const left = delimiter.startsWith(':');
  const right = delimiter.endsWith(':');
  return left && right ? 'center' : right ? 'right' : left ? 'left' : null;
}

function parseTable(state: EditorState, tableNode: SyntaxNode): TableModel | null {
  const header: string[] = [];
  const rows: string[][] = [];

  const cursor = tableNode.cursor();
  if (!cursor.firstChild()) return null;

  do {
    // Cells from the row's text rather than lezer's `TableCell` nodes:
    // lezer emits no node for an empty cell.
    const line = state.doc.lineAt(cursor.from).text;
    if (cursor.name === 'TableHeader') {
      header.push(...splitRowCells(line));
    } else if (cursor.name === 'TableRow') {
      rows.push(splitRowCells(line));
    }
  } while (cursor.nextSibling());

  if (header.length === 0) return null;
  const headerLine = state.doc.lineAt(tableNode.from);
  const align = headerLine.number < state.doc.lines
    ? splitRowCells(state.doc.line(headerLine.number + 1).text).map(alignment)
    : [];
  return { header, rows, align };
}

// Escape cell content so it can't break the row's GFM structure: an
// unescaped `|` would split the cell into two columns, and a stray
// newline would terminate the table. A pipe that's already escaped is
// left alone so serialize is idempotent.
function escapeCell(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/(?<!\\)\|/g, '\\|');
}

const DELIMITER: Record<string, string> = { left: ':---', center: ':---:', right: '---:' };

export function serializeTable(model: TableModel): string {
  const columnCount = model.header.length;
  const lines: string[] = [];
  lines.push('| ' + model.header.map(escapeCell).join(' | ') + ' |');
  lines.push('| ' + model.header.map((_, c) => DELIMITER[model.align?.[c] ?? ''] ?? '---').join(' | ') + ' |');
  for (const row of model.rows) {
    const padded: string[] = [];
    for (let c = 0; c < columnCount; c++) padded.push(escapeCell(row[c] ?? ''));
    lines.push('| ' + padded.join(' | ') + ' |');
  }
  return lines.join('\n');
}

/** The cell texts row by row, rows padded to the header's width. */
function cellTexts(model: TableModel): string[] {
  return [
    ...model.header,
    ...model.rows.flatMap((row) => model.header.map((_, c) => row[c] ?? '')),
  ];
}

function sameModel(a: TableModel, b: TableModel): boolean {
  const textsA = cellTexts(a);
  const textsB = cellTexts(b);
  return (
    a.rows.length === b.rows.length &&
    a.header.length === b.header.length &&
    textsA.every((text, i) => text === textsB[i]) &&
    a.header.every((_, c) => (a.align?.[c] ?? null) === (b.align?.[c] ?? null))
  );
}

// ---- rendering cells -------------------------------------------------

/**
 * Block syntax the cell editors' parser leaves out: a cell's text is one
 * paragraph of inline markdown (for `markdown({ extensions: [{ remove }] })`).
 */
export const TABLE_CELL_BLOCK_SYNTAX = [
  'LinkReference',
  'IndentedCode',
  'FencedCode',
  'Blockquote',
  'HorizontalRule',
  'BulletList',
  'OrderedList',
  'ATXHeading',
  'HTMLBlock',
  'SetextHeading',
  'Table',
  'TaskList',
  'Frontmatter',
];

const cellParsers = new WeakMap<object, MarkdownParser>();

/** The editor's markdown parser without block syntax. */
function cellParser(state: EditorState): MarkdownParser | null {
  const parser = state.facet(language)?.parser as MarkdownParser | undefined;
  if (!parser || !('blockParsers' in parser)) return null;
  let cell = cellParsers.get(parser);
  if (!cell) {
    cell = parser.configure({ remove: TABLE_CELL_BLOCK_SYNTAX });
    cellParsers.set(parser, cell);
  }
  return cell;
}

/**
 * A cell's text as GFM parses it inline (`\|` is a `|`), and for each of
 * its characters (and its end) the offset in the cell's source.
 */
function cellText(raw: string): { text: string; offsets: number[] } {
  let text = '';
  const offsets: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && raw[i + 1] === '|') i++;
    offsets.push(i);
    text += raw[i];
  }
  offsets.push(raw.length);
  return { text, offsets };
}

const MARK_CLASS: Record<string, string> = {
  StrongEmphasis: 'cm-atomic-strong',
  Emphasis: 'cm-atomic-em',
  InlineCode: 'cm-atomic-inline-code',
  Strikethrough: 'cm-atomic-strike',
  Highlight: 'cm-atomic-highlight',
};

const HIDDEN_SYNTAX = new Set([
  'EmphasisMark',
  'CodeMark',
  'StrikethroughMark',
  'HighlightMark',
  'LinkMark',
  'LinkTitle',
  'LinkLabel',
]);

function decodeEntity(entity: string): string {
  const textarea = document.createElement('textarea');
  textarea.innerHTML = entity;
  return textarea.value;
}

/**
 * A cell's markdown rendered like the live preview shows an inactive line,
 * from the editor's own parser. Text runs carry `data-t` (their offset in
 * the cell text), other elements `data-start`, so a point maps back to the
 * source.
 */
export function renderCellContent(view: EditorView, raw: string): DocumentFragment {
  const { text } = cellText(raw);
  const out = document.createDocumentFragment();
  const parser = cellParser(view.state);
  const wikiLinks = findWikiLinksInLine(text, 0);

  const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, start: number) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.dataset.start = String(start);
    return node;
  };
  const run = (from: number, to: number, parent: Node) => {
    if (from >= to) return;
    const span = document.createElement('span');
    span.dataset.t = String(from);
    span.textContent = text.slice(from, to);
    parent.appendChild(span);
  };
  const wikiLink = (link: ParsedWikiLink, parent: Node) => {
    const node = wikiLinkElement(view, link);
    if (!node) return run(link.from, link.to, parent);
    node.dataset.start = String(link.from);
    parent.appendChild(node);
  };

  // The node's children and the wiki links at this level (those not
  // inside a single child), in order, with the text between them. Lezer
  // reads the brackets of a wiki link as a link or image (`![[a.png]]`):
  // those don't count as containing it.
  const children = (node: SyntaxNode | null, from: number, to: number, parent: Node) => {
    const nodes: SyntaxNode[] = [];
    for (let child = node?.firstChild ?? null; child; child = child.nextSibling) {
      if (child.to > from && child.from < to) nodes.push(child);
    }
    const contains = (n: SyntaxNode, link: ParsedWikiLink) =>
      n.from <= link.from && link.to <= n.to && n.name !== 'Link' && n.name !== 'Image';
    const links = wikiLinks.filter(
      (link) => link.from >= from && link.to <= to && !nodes.some((n) => contains(n, link)),
    );
    const items: { from: number; to: number; node?: SyntaxNode; link?: ParsedWikiLink }[] = [
      ...nodes
        .filter((n) => !links.some((link) => n.from < link.to && link.from < n.to))
        .map((n) => ({ from: n.from, to: n.to, node: n })),
      ...links.map((link) => ({ from: link.from, to: link.to, link })),
    ].sort((a, b) => a.from - b.from);

    let pos = from;
    for (const item of items) {
      run(pos, item.from, parent);
      if (item.link) wikiLink(item.link, parent);
      else if (item.node) render(item.node, parent);
      pos = Math.max(pos, item.to);
    }
    run(pos, to, parent);
  };

  const render = (node: SyntaxNode, parent: Node) => {
    const name = node.name;
    if (HIDDEN_SYNTAX.has(name)) return;
    const markClass = MARK_CLASS[name];
    if (markClass) {
      const span = element('span', markClass, node.from);
      children(node, node.from, node.to, span);
      parent.appendChild(span);
      return;
    }
    switch (name) {
      case 'Link': {
        const marks = node.getChildren('LinkMark');
        const close = marks.find((mark) => text[mark.from] === ']');
        if (!marks[0] || !close) return run(node.from, node.to, parent);
        const url = node.getChildren('URL').find((u) => u.from >= close.to);
        const span = element('span', url ? 'cm-atomic-link' : '', node.from);
        if (url) span.dataset.url = text.slice(url.from, url.to);
        children(node, marks[0].to, close.from, span);
        parent.appendChild(span);
        return;
      }
      case 'URL':
      case 'Autolink': {
        const url = name === 'URL' ? node : node.getChild('URL');
        if (!url) return run(node.from, node.to, parent);
        const span = element('span', 'cm-atomic-link', node.from);
        span.dataset.url = text.slice(url.from, url.to);
        run(url.from, url.to, span);
        parent.appendChild(span);
        return;
      }
      case 'Image': {
        const url = node.getChild('URL');
        const marks = node.getChildren('LinkMark');
        if (!url || marks.length < 2) return run(node.from, node.to, parent);
        const image = element('img', 'cm-atomic-table-cell-image', node.from);
        image.src = text.slice(url.from, url.to);
        image.alt = text.slice(marks[0].to, marks[1].from);
        parent.appendChild(image);
        return;
      }
      case 'Escape':
        return run(node.from + 1, node.to, parent);
      case 'Entity': {
        const span = element('span', '', node.from);
        span.textContent = decodeEntity(text.slice(node.from, node.to));
        parent.appendChild(span);
        return;
      }
      case 'HTMLTag':
        // `<br>` is how GFM tables break lines in a cell.
        if (/^<br\s*\/?>$/i.test(text.slice(node.from, node.to))) {
          parent.appendChild(element('br', '', node.from));
          return;
        }
        return run(node.from, node.to, parent);
      default:
        children(node, node.from, node.to, parent);
    }
  };

  if (parser) children(parser.parse(text).topNode, 0, text.length, out);
  else children(null, 0, text.length, out);
  return out;
}

/** The offset in a cell's source at a point in its rendered content (the end if it isn't on text). */
function sourceOffsetAt(cell: HTMLElement, x: number, y: number): number {
  const raw = cell.dataset.raw ?? '';
  const { offsets } = cellText(raw);
  const caret = document.caretRangeFromPoint?.(x, y);
  const node = caret?.startContainer;
  const element = node?.nodeType === Node.TEXT_NODE ? node.parentElement : null;
  const located = element?.closest<HTMLElement>('[data-t], [data-start]');
  if (!caret || !located || !cell.contains(located)) return raw.length;
  const t = located.dataset.t != null && located === element
    ? Number(located.dataset.t) + caret.startOffset
    : Number(located.dataset.start);
  return offsets[Math.min(t, offsets.length - 1)];
}

function contentOf(cell: HTMLElement): HTMLElement | null {
  return cell.querySelector<HTMLElement>(':scope > .cm-atomic-table-cell-content');
}

function renderStatic(view: EditorView, cell: HTMLElement): void {
  contentOf(cell)?.replaceChildren(renderCellContent(view, cell.dataset.raw ?? ''));
}

// ---- positions --------------------------------------------------------

// posAtDOM on a block-replace widget returns the start of the replaced
// range. Walk the tree from there to find the enclosing Table node so
// we target the current range (positions shift as the user types).
function findCurrentTableRange(
  view: EditorView,
  dom: HTMLElement,
): { from: number; to: number } | null {
  let pos: number;
  try {
    pos = view.posAtDOM(dom);
  } catch {
    return null;
  }
  if (pos < 0) return null;
  const tree = syntaxTree(view.state);
  let node: SyntaxNode | null = tree.resolveInner(pos, 1);
  while (node && node.name !== 'Table') node = node.parent;
  if (node) return { from: node.from, to: node.to };

  // Fallback: scan for the nearest Table node containing or starting
  // at pos.
  let found: SyntaxNode | null = null;
  tree.iterate({
    enter: (n) => {
      if (n.name !== 'Table') return;
      if (n.from <= pos && n.to >= pos) {
        found = n.node;
        return false;
      }
    },
  });
  if (found) return { from: (found as SyntaxNode).from, to: (found as SyntaxNode).to };
  return null;
}

function getAllCells(wrap: HTMLElement): HTMLElement[] {
  return Array.from(wrap.querySelectorAll<HTMLElement>('th, td'));
}

function cellRowIndex(cell: HTMLElement): number {
  // Rows are indexed within tbody (header isn't a "row" we can
  // insert-above; header context items are column-only).
  const tr = cell.closest<HTMLElement>('tr');
  const tbody = tr?.closest<HTMLElement>('tbody');
  if (!tr || !tbody) return -1;
  return Array.from(tbody.querySelectorAll<HTMLElement>('tr')).indexOf(tr);
}

function cellColIndex(cell: HTMLElement): number {
  const tr = cell.closest<HTMLElement>('tr');
  if (!tr) return -1;
  return Array.from(tr.querySelectorAll<HTMLElement>('th, td')).indexOf(cell);
}

/**
 * The source range of a cell's content. With `pad`, a row with fewer
 * cells than the header gets the missing ones, so every cell can be edited.
 */
function cellRange(view: EditorView, cell: HTMLElement, pad: boolean): { from: number; to: number } | null {
  const wrap = cell.closest<HTMLElement>('.cm-atomic-table');
  const table = wrap ? findCurrentTableRange(view, wrap) : null;
  if (!table) return null;
  const doc = view.state.doc;
  const isHeader = cell.tagName === 'TH';
  const lineNumber = doc.lineAt(table.from).number + (isHeader ? 0 : 2 + cellRowIndex(cell));
  if (lineNumber > doc.lines || doc.line(lineNumber).from > table.to) return null;
  const col = cellColIndex(cell);
  let line = doc.line(lineNumber);
  let ranges = cellRanges(line.text, line.from);
  if (col >= ranges.length && pad && !view.state.facet(readOnlyFacet)) {
    const text = line.text.trimEnd();
    const insert = (text.endsWith('|') ? '' : ' |') + '  |'.repeat(col + 1 - ranges.length);
    view.dispatch({ changes: { from: line.from + text.length, insert } });
    line = view.state.doc.line(lineNumber);
    ranges = cellRanges(line.text, line.from);
  }
  return ranges[col] ?? null;
}

/**
 * The source position at a point in a table cell, or null if the point
 * isn't in one. (`posAtCoords` only finds the start of a table: it's a
 * block widget.)
 */
export function tablePosAtCoords(
  view: EditorView,
  coords: { x: number; y: number },
  target: EventTarget | null,
): number | null {
  const cell = target instanceof Element
    ? target.closest<HTMLElement>('.cm-atomic-table th, .cm-atomic-table td')
    : null;
  if (!cell || !view.contentDOM.contains(cell)) return null;
  const session = cellSessions.get(cell);
  if (session) {
    const pos = session.sub.posAtCoords(coords);
    return pos == null ? null : session.from + pos;
  }
  const range = cellRange(view, cell, false);
  if (!range) return null;
  return range.from + Math.min(sourceOffsetAt(cell, coords.x, coords.y), range.to - range.from);
}

// ---- cell editors -----------------------------------------------------

/** Changes the cell editor makes in the main document. */
const fromCellEditor = Annotation.define<boolean>();
/** Changes of the main document the cell editor takes over. */
const fromMainEditor = Annotation.define<boolean>();

interface CellSession {
  main: EditorView;
  sub: EditorView;
  cell: HTMLElement;
  /** Where the cell editor's document starts in the main document. */
  from: number;
}

const sessions = new WeakMap<EditorView, CellSession>();
const cellSessions = new WeakMap<HTMLElement, CellSession>();

/** Extensions of the editors in table cells, see `TablesConfig.cellExtensions`. */
const tableCellExtensions = Facet.define<Extension, Extension[]>();

/** Edits the cell in an editor of its own, with the cursor at `offset` in its source. */
function activateCell(view: EditorView, cell: HTMLElement, offset: number | 'end' = 'end'): void {
  if (view.state.facet(readOnlyFacet)) return;
  endSession(view);
  const range = cellRange(view, cell, true);
  const content = contentOf(cell);
  if (!range || !content) return;
  const doc = view.state.sliceDoc(range.from, range.to);
  const anchor = offset === 'end' ? doc.length : Math.max(0, Math.min(offset, doc.length));

  const session = { main: view, cell, from: range.from } as CellSession;
  session.sub = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor },
      extensions: [cellEditorExtensions(session), view.state.facet(tableCellExtensions)],
    }),
    dispatchTransactions: (transactions, sub) => forwardToMain(session, transactions, sub),
  });
  sessions.set(view, session);
  cellSessions.set(cell, session);
  cell.classList.add('cm-atomic-table-cell-active');
  cell.appendChild(session.sub.dom);
  session.sub.focus();
}

function endSession(view: EditorView, render = true): void {
  const session = sessions.get(view);
  if (!session) return;
  sessions.delete(view);
  cellSessions.delete(session.cell);
  // Destroyed after the event or transaction that ends it, which may be
  // one of its own.
  session.sub.dom.remove();
  queueMicrotask(() => session.sub.destroy());
  session.cell.classList.remove('cm-atomic-table-cell-active');
  if (render) renderStatic(view, session.cell);
}

function forwardToMain(session: CellSession, transactions: readonly Transaction[], sub: EditorView): void {
  sub.update(transactions);
  for (const tr of transactions) {
    if (!tr.docChanged || tr.annotation(fromMainEditor)) continue;
    const changes: ChangeSpec[] = [];
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      changes.push({ from: session.from + fromA, to: session.from + toA, insert: inserted });
    });
    session.main.dispatch({
      changes,
      // So the main history restores the cursor into the cell.
      selection: { anchor: session.from + tr.newSelection.main.head },
      annotations: [
        fromCellEditor.of(true),
        Transaction.userEvent.of(tr.annotation(Transaction.userEvent) ?? 'input'),
      ],
    });
  }
}

/** Takes changes of the cell's text from elsewhere (undo, a reload) into its editor. */
const cellSessionSync = ViewPlugin.fromClass(
  class {
    constructor(readonly view: EditorView) {}

    update(update: ViewUpdate): void {
      const session = sessions.get(update.view);
      if (!session || !update.docChanged) return;
      if (update.transactions.every((tr) => !tr.docChanged || tr.annotation(fromCellEditor))) return;
      const range = session.cell.isConnected ? cellRange(update.view, session.cell, false) : null;
      if (!range) {
        endSession(update.view, false);
        return;
      }
      session.from = range.from;
      const text = update.state.sliceDoc(range.from, range.to);
      const current = session.sub.state.doc.toString();
      if (text === current) return;
      let start = 0;
      while (start < text.length && start < current.length && text[start] === current[start]) start++;
      let end = 0;
      while (
        end < text.length - start &&
        end < current.length - start &&
        text[text.length - 1 - end] === current[current.length - 1 - end]
      ) end++;
      const head = update.state.selection.main.head;
      session.sub.dispatch({
        changes: { from: start, to: current.length - end, insert: text.slice(start, text.length - end) },
        selection: head >= range.from && head <= range.to ? { anchor: head - range.from } : undefined,
        annotations: fromMainEditor.of(true),
      });
    }

    destroy(): void {
      endSession(this.view, false);
    }
  },
);

/** A typed or pasted `|` is escaped (unless it is already), line breaks become spaces. */
function keepRowIntact(tr: Transaction): Transaction | TransactionSpec {
  if (!tr.docChanged || tr.annotation(fromMainEditor)) return tr;
  let changed = false;
  const specs: ChangeSpec[] = [];
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const text = inserted.toString();
    let sanitized = '';
    let previous = tr.startState.sliceDoc(Math.max(0, fromA - 1), fromA);
    for (const character of text.replace(/\r?\n/g, ' ')) {
      sanitized += character === '|' && previous !== '\\' ? '\\|' : character;
      previous = character;
    }
    if (sanitized !== text) changed = true;
    specs.push({ from: fromA, to: toA, insert: sanitized });
  });
  if (!changed) return tr;
  const changes = ChangeSet.of(specs, tr.startState.doc.length);
  return {
    changes,
    selection: EditorSelection.cursor(changes.mapPos(tr.startState.selection.main.head, 1)),
    annotations: tr.annotation(Transaction.userEvent) ? Transaction.userEvent.of(tr.annotation(Transaction.userEvent)!) : [],
  };
}

function cellEditorExtensions(session: CellSession): Extension {
  const { main, cell } = session;
  const atEdge = (sub: EditorView, dir: -1 | 1) => {
    const range = sub.state.selection.main;
    return range.empty && range.head === (dir < 0 ? 0 : sub.state.doc.length);
  };
  // On the first (last) visual line of the cell.
  const onEdgeLine = (sub: EditorView, dir: -1 | 1) => {
    const range = sub.state.selection.main;
    if (!range.empty) return false;
    const here = sub.coordsAtPos(range.head);
    const edge = sub.coordsAtPos(dir < 0 ? 0 : sub.state.doc.length);
    return !here || !edge || Math.abs(here.top - edge.top) < 2;
  };
  // After the key event: these end this cell editor.
  const later = (action: () => unknown) => () => {
    queueMicrotask(() => {
      if (sessions.get(main) === session) action();
    });
    return true;
  };
  return [
    Prec.high(
      keymap.of([
        {
          key: 'Tab',
          run: later(() => moveToCell(main, cell, 1, 'end', true)),
          shift: later(() => moveToCell(main, cell, -1, 'end')),
        },
        {
          key: 'Enter',
          run: later(() => moveToCell(main, cell, 1, 'end', true)),
          shift: later(() => moveToCell(main, cell, -1, 'end')),
        },
        { key: 'Escape', run: later(() => leaveTable(main, cell, 1)) },
        { key: 'Mod-z', run: later(() => undo(main)), preventDefault: true },
        { key: 'Mod-Shift-z', run: later(() => redo(main)), preventDefault: true },
        { key: 'Mod-y', run: later(() => redo(main)), preventDefault: true },
        { key: 'ArrowUp', run: (sub) => onEdgeLine(sub, -1) && later(() => moveToRow(main, cell, -1))() },
        { key: 'ArrowDown', run: (sub) => onEdgeLine(sub, 1) && later(() => moveToRow(main, cell, 1))() },
        { key: 'ArrowLeft', run: (sub) => atEdge(sub, -1) && later(() => moveToCell(main, cell, -1, 'end'))() },
        { key: 'ArrowRight', run: (sub) => atEdge(sub, 1) && later(() => moveToCell(main, cell, 1, 'start'))() },
      ]),
    ),
    EditorState.transactionFilter.of(keepRowIntact),
    EditorView.domEventHandlers({
      blur: (_event, sub) => {
        // Not when the window loses the focus: the cell is still edited when it comes back.
        setTimeout(() => {
          if (sessions.get(main) === session && document.hasFocus() && !sub.hasFocus) endSession(main);
        }, 0);
        return false;
      },
    }),
  ];
}

/** Edits the next (previous) cell; Tab past the last one adds a row. */
function moveToCell(view: EditorView, cell: HTMLElement, dir: 1 | -1, at: 'start' | 'end', appendAtEnd = false): boolean {
  const wrap = cell.closest<HTMLElement>('.cm-atomic-table');
  if (!wrap) return false;
  const cells = getAllCells(wrap);
  const next = cells.indexOf(cell) + dir;
  if (next < 0) return leaveTable(view, cell, -1);
  if (next >= cells.length) return appendAtEnd ? appendRow(view, wrap) : leaveTable(view, cell, 1);
  activateCell(view, cells[next], at === 'start' ? 0 : 'end');
  return true;
}

/** Edits the cell above (below), or leaves the table. */
function moveToRow(view: EditorView, cell: HTMLElement, dir: 1 | -1): boolean {
  const wrap = cell.closest<HTMLElement>('.cm-atomic-table');
  const rows = wrap ? Array.from(wrap.querySelectorAll<HTMLElement>('tr')) : [];
  const row = rows[rows.indexOf(cell.closest<HTMLElement>('tr')!) + dir];
  const target = row?.querySelectorAll<HTMLElement>('th, td')[cellColIndex(cell)];
  if (!target) return leaveTable(view, cell, dir);
  activateCell(view, target, 'end');
  return true;
}

/** Puts the main editor's cursor on the line before (after) the table. */
function leaveTable(view: EditorView, cell: HTMLElement, dir: 1 | -1): boolean {
  const wrap = cell.closest<HTMLElement>('.cm-atomic-table');
  const table = wrap ? findCurrentTableRange(view, wrap) : null;
  endSession(view);
  if (!table) return true;
  const doc = view.state.doc;
  const first = doc.lineAt(table.from);
  const last = doc.lineAt(table.to);
  const anchor = dir < 0
    ? (first.number > 1 ? first.from - 1 : first.from)
    : (last.number < doc.lines ? last.to + 1 : last.to);
  view.focus();
  view.dispatch({ selection: { anchor }, scrollIntoView: true });
  return true;
}

function findWrapAt(view: EditorView, from: number): HTMLElement | null {
  for (const wrap of view.contentDOM.querySelectorAll<HTMLElement>('.cm-atomic-table')) {
    try {
      if (view.posAtDOM(wrap) === from) return wrap;
    } catch {
      // posAtDOM can throw on detached/transitional DOM nodes.
    }
  }
  return null;
}

/** Adds an empty row after the last one and edits its first cell. */
function appendRow(view: EditorView, wrap: HTMLElement): boolean {
  if (view.state.facet(readOnlyFacet)) return false;
  const table = findCurrentTableRange(view, wrap);
  if (!table) return false;
  const columns = wrap.querySelectorAll('thead th').length;
  const last = view.state.doc.lineAt(table.to);
  endSession(view);
  view.dispatch({
    changes: { from: last.to, insert: '\n| ' + Array<string>(columns).fill('').join(' | ') + ' |' },
    annotations: Transaction.userEvent.of('input'),
  });
  // The row count changed, so the table was rebuilt.
  const rows = findWrapAt(view, table.from)?.querySelectorAll<HTMLElement>('tbody tr');
  const cell = rows?.[rows.length - 1]?.querySelector<HTMLElement>('td');
  if (cell) activateCell(view, cell, 'end');
  return true;
}

// ---- widget ---------------------------------------------------------

class TableWidget extends WidgetType {
  constructor(
    readonly model: TableModel,
    readonly readOnly: boolean,
    /** Changes when wiki links resolve, so the cells render again. */
    readonly revision: number,
  ) {
    super();
  }

  eq(other: TableWidget): boolean {
    return other.readOnly === this.readOnly && other.revision === this.revision && sameModel(other.model, this.model);
  }

  private get shape(): string {
    return `${this.model.header.length}x${this.model.rows.length}`;
  }

  // Same shape: update the cells in place (the cell being edited keeps its
  // editor), so typing doesn't rebuild the table.
  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    if (dom.dataset.shape !== this.shape || dom.dataset.readOnly !== String(this.readOnly)) return false;
    const resolved = dom.dataset.revision !== String(this.revision);
    const texts = cellTexts(this.model);
    const columns = this.model.header.length;
    getAllCells(dom).forEach((cell, i) => {
      cell.style.textAlign = this.model.align?.[i % columns] ?? '';
      if (cell.dataset.raw === texts[i] && !(resolved && texts[i].includes('[['))) return;
      cell.dataset.raw = texts[i];
      if (!cellSessions.has(cell)) renderStatic(view, cell);
    });
    dom.dataset.revision = String(this.revision);
    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-atomic-table';
    wrap.dataset.shape = this.shape;
    wrap.dataset.readOnly = String(this.readOnly);
    wrap.dataset.revision = String(this.revision);

    const table = document.createElement('table');
    wrap.appendChild(table);
    const columns = this.model.header.length;
    const row = (tag: 'th' | 'td', texts: string[]) => {
      const tr = document.createElement('tr');
      for (let c = 0; c < columns; c++) tr.appendChild(makeCell(view, tag, texts[c] ?? '', this.model.align?.[c] ?? null));
      return tr;
    };
    const thead = document.createElement('thead');
    thead.appendChild(row('th', this.model.header));
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (const texts of this.model.rows) tbody.appendChild(row('td', texts));
    table.appendChild(tbody);
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    for (const cell of getAllCells(dom)) {
      const session = cellSessions.get(cell);
      if (session) endSession(session.main, false);
    }
  }

  // The cells handle their events (and the cell editors theirs); CM6
  // stays out of events within the widget.
  ignoreEvent(): boolean {
    return true;
  }
}

function makeCell(view: EditorView, tag: 'th' | 'td', raw: string, align: Alignment): HTMLElement {
  const cell = document.createElement(tag);
  cell.dataset.raw = raw;
  if (align) cell.style.textAlign = align;
  const content = document.createElement('div');
  content.className = 'cm-atomic-table-cell-content';
  cell.appendChild(content);
  renderStatic(view, cell);

  // Links open (wiki links on click, other links on their icon, in
  // read-only mode on click); elsewhere a click edits the cell, with the
  // cursor where it was clicked.
  const linkTarget = (event: MouseEvent) => {
    if (!(event.target instanceof Element)) return null;
    if (event.target.closest('[data-wiki-link-target]')) return event.target;
    return view.state.facet(readOnlyFacet)
      ? event.target.closest<HTMLElement>('.cm-atomic-link')
      : linkIconHitTarget(event, content);
  };
  cell.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || cellSessions.has(cell)) return;
    if (linkTarget(event)) {
      event.preventDefault();
      return;
    }
    if (view.state.facet(readOnlyFacet)) return;
    event.preventDefault();
    activateCell(view, cell, sourceOffsetAt(cell, event.clientX, event.clientY));
  });
  cell.addEventListener('click', (event) => {
    if (cellSessions.has(cell)) return;
    if (openWikiLinkFromEvent(view, event)) {
      event.preventDefault();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    const url = linkTarget(event)?.closest<HTMLElement>('[data-url]')?.dataset.url;
    if (!url) return;
    event.preventDefault();
    view.state.facet(tableLinkClickFacet)(url);
  });
  cell.addEventListener('contextmenu', (event) => {
    if (view.state.facet(readOnlyFacet)) return;
    event.preventDefault();
    event.stopPropagation();
    openCellMenu(view, cell, event.clientX, event.clientY);
  });
  return cell;
}

// ---- context menu -------------------------------------------------

function currentModel(view: EditorView, wrap: HTMLElement): { model: TableModel; range: { from: number; to: number } } | null {
  const range = findCurrentTableRange(view, wrap);
  if (!range) return null;
  let node: SyntaxNode | null = syntaxTree(view.state).resolveInner(range.from, 1);
  while (node && node.name !== 'Table') node = node.parent;
  const model = node ? parseTable(view.state, node) : null;
  return model ? { model, range } : null;
}

function updateModel(view: EditorView, wrap: HTMLElement, change: (model: TableModel) => void): void {
  // A menu can outlive the editable widget that created it when the
  // host toggles reading mode.
  if (view.state.facet(readOnlyFacet)) return;
  const current = currentModel(view, wrap);
  if (!current) return;
  endSession(view);
  change(current.model);
  view.dispatch({
    changes: { from: current.range.from, to: current.range.to, insert: serializeTable(current.model) },
  });
}

function openCellMenu(
  view: EditorView,
  cell: HTMLElement,
  x: number,
  y: number,
): void {
  const wrap = cell.closest<HTMLElement>('.cm-atomic-table');
  if (!wrap) return;
  const isHeader = cell.tagName === 'TH';
  const row = cellRowIndex(cell);
  const col = cellColIndex(cell);

  const menu = document.createElement('div');
  menu.className = 'cm-atomic-table-menu';
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  type MenuItem = { label: string; action: (model: TableModel) => void } | 'separator';
  const items: MenuItem[] = [];

  if (!isHeader) {
    items.push({ label: 'Insert row above', action: (m) => m.rows.splice(row, 0, m.header.map(() => '')) });
    items.push({ label: 'Insert row below', action: (m) => m.rows.splice(row + 1, 0, m.header.map(() => '')) });
    items.push({
      label: 'Delete row',
      action: (m) => {
        if (row >= 0 && row < m.rows.length) m.rows.splice(row, 1);
      },
    });
    items.push('separator');
  }

  const insertColumn = (m: TableModel, at: number) => {
    m.header.splice(at, 0, '');
    m.align?.splice(at, 0, null);
    for (const r of m.rows) r.splice(at, 0, '');
  };
  items.push({ label: 'Insert column left', action: (m) => insertColumn(m, col) });
  items.push({ label: 'Insert column right', action: (m) => insertColumn(m, col + 1) });
  items.push({
    label: 'Delete column',
    action: (m) => {
      // Don't leave the table with zero columns — lezer wouldn't
      // re-parse that as a Table.
      if (m.header.length <= 1 || col < 0) return;
      m.header.splice(col, 1);
      m.align?.splice(col, 1);
      for (const r of m.rows) r.splice(col, 1);
    },
  });

  let dismissed = false;
  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    menu.remove();
    document.removeEventListener('mousedown', onDocDown, true);
    document.removeEventListener('keydown', onDocKey, true);
  };
  const onDocDown = (event: MouseEvent) => {
    if (event.target instanceof Node && menu.contains(event.target)) return;
    dismiss();
  };
  const onDocKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') dismiss();
  };

  for (const item of items) {
    if (item === 'separator') {
      const sep = document.createElement('div');
      sep.className = 'cm-atomic-table-menu-sep';
      menu.appendChild(sep);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cm-atomic-table-menu-item';
    btn.textContent = item.label;
    btn.addEventListener('click', () => {
      updateModel(view, wrap, item.action);
      dismiss();
    });
    menu.appendChild(btn);
  }

  document.body.appendChild(menu);

  // Clip the menu inside the viewport if it overflows.
  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth) {
    menu.style.left = `${Math.max(4, window.innerWidth - rect.width - 4)}px`;
  }
  if (rect.bottom > window.innerHeight) {
    menu.style.top = `${Math.max(4, window.innerHeight - rect.height - 4)}px`;
  }

  // Deferred listener attach so the current contextmenu→document
  // mousedown cycle doesn't immediately dismiss us.
  setTimeout(() => {
    if (dismissed) return;
    document.addEventListener('mousedown', onDocDown, true);
    document.addEventListener('keydown', onDocKey, true);
  }, 0);
}

// Backspace at the line immediately after a table normally deletes
// the `\n` separator and merges the line-below into the table's last
// source line. Instead, select the whole Table range — same pattern
// Obsidian uses for treating the table as an atomic unit for deletion.
// The caller can press backspace again to actually delete the selected
// table.
function backspaceAtTableBoundary(view: EditorView): boolean {
  const { state } = view;
  if (state.facet(readOnlyFacet)) return false;
  const sel = state.selection.main;
  if (!sel.empty) return false;
  const pos = sel.head;
  if (pos === 0) return false;

  const tree = syntaxTree(state);
  let tableBefore: SyntaxNode | null = null;

  // `table.to` is the position just after the table's last character —
  // if the caret sits on the next line, `pos` will be one past it.
  tree.iterate({
    from: Math.max(0, pos - 2),
    to: pos,
    enter: (n) => {
      if (n.name !== 'Table') return;
      if (n.to === pos || n.to + 1 === pos) {
        tableBefore = n.node;
      }
    },
  });

  if (!tableBefore) return false;

  const range: SyntaxNode = tableBefore;
  view.dispatch({
    selection: EditorSelection.range(range.from, range.to),
  });
  return true;
}

// ---- state field ----------------------------------------------------

function buildTableWidgets(state: EditorState, revision: number): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const readOnly = state.facet(readOnlyFacet);
  // Force full-doc parse so tables past the initial parsed region
  // also get the widget treatment. 200ms budget bounds the worst case.
  const tree =
    ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
  const doc = state.doc;

  tree.iterate({
    enter: (node) => {
      if (node.name !== 'Table') return;
      const model = parseTable(state, node.node);
      if (!model) return;

      // Block-replace needs whole-line coverage.
      const startLine = doc.lineAt(node.from);
      const endLine = doc.lineAt(node.to);
      ranges.push(
        Decoration.replace({
          widget: new TableWidget(model, readOnly, revision),
          block: true,
        }).range(startLine.from, endLine.to),
      );
      return false; // don't descend
    },
  });

  return Decoration.set(ranges, true);
}

// Detect whether a doc change could have added, removed, or modified
// a Table node: an existing table decoration overlaps the changed range,
// or a line touched by the change contains a pipe `|`. If neither fires,
// skip the full-doc walk and just map existing decorations.
function changeAffectsTables(tr: Transaction, existing: DecorationSet): boolean {
  let affected = false;
  tr.changes.iterChanges((fromA, toA) => {
    if (affected) return;
    existing.between(fromA, toA, () => {
      affected = true;
      return false;
    });
  });
  if (affected) return true;

  const state = tr.state;
  tr.changes.iterChanges((_fromA, _toA, fromB, toB) => {
    if (affected) return;
    const startLine = state.doc.lineAt(fromB);
    const endLine = toB > startLine.to ? state.doc.lineAt(toB) : startLine;
    for (let n = startLine.number; n <= endLine.number; n++) {
      if (state.doc.line(n).text.includes('|')) {
        affected = true;
        break;
      }
    }
  });
  return affected;
}

function tablesMention(decorations: DecorationSet, targets: string[]): boolean {
  let found = false;
  decorations.between(0, Number.MAX_SAFE_INTEGER, (_from, _to, decoration) => {
    const widget = decoration.spec.widget;
    if (widget instanceof TableWidget && cellTexts(widget.model).some((text) => targets.some((t) => text.includes(t)))) {
      found = true;
      return false;
    }
  });
  return found;
}

const tableField = StateField.define<{ decorations: DecorationSet; revision: number }>({
  create: (state) => ({ decorations: buildTableWidgets(state, 0), revision: 0 }),
  update(value, tr) {
    // Wiki links in cells resolved: render those cells again.
    const targets = resolvedWikiLinkTargets(tr);
    if (targets.length > 0 && !tr.docChanged && tablesMention(value.decorations, targets)) {
      const revision = value.revision + 1;
      return { decorations: buildTableWidgets(tr.state, revision), revision };
    }
    // Tree-growth effect: lezer's background parser caught up to a
    // region that wasn't parsed when we last built. Reading-mode toggle:
    // cells become editable / inert.
    if (
      tr.effects.some((effect) => effect.is(treeGrowthEffect)) ||
      tr.startState.facet(readOnlyFacet) !== tr.state.facet(readOnlyFacet)
    ) {
      return { decorations: buildTableWidgets(tr.state, value.revision), revision: value.revision };
    }
    if (!tr.docChanged) return value;
    if (!changeAffectsTables(tr, value.decorations)) {
      return { decorations: value.decorations.map(tr.changes), revision: value.revision };
    }
    return { decorations: buildTableWidgets(tr.state, value.revision), revision: value.revision };
  },
  provide: (f) => EditorView.decorations.from(f, (value) => value.decorations),
});

export interface TablesConfig {
  /**
   * Called when the user clicks the external-link icon on a link
   * rendered inside a table cell. Defaults to `window.open(url,
   * '_blank', 'noopener,noreferrer')`.
   */
  onLinkClick?: (url: string) => void;
  /**
   * Extensions of the editors in table cells: the markdown language
   * (without block syntax, see `TABLE_CELL_BLOCK_SYNTAX`), the theme, the
   * live preview, wiki links… Without them a cell is edited as plain text.
   */
  cellExtensions?: Extension;
}

const defaultLinkOpener = (url: string): void => {
  try {
    window.open(url, '_blank', 'noopener,noreferrer');
  } catch {
    // window.open can throw in sandboxed iframes etc.
  }
};

// Per-view facet so the cells' click handler can look up the current
// link-click callback.
export const tableLinkClickFacet = Facet.define<
  (url: string) => void,
  (url: string) => void
>({
  combine: (values) => values[0] ?? defaultLinkOpener,
});

export function tables(config: TablesConfig = {}): Extension {
  return [
    tableField,
    treeProgressPlugin,
    cellSessionSync,
    ...(config.onLinkClick ? [tableLinkClickFacet.of(config.onLinkClick)] : []),
    ...(config.cellExtensions ? [tableCellExtensions.of(config.cellExtensions)] : []),
    // Prec.high so we run before the default Backspace binding.
    Prec.high(keymap.of([{ key: 'Backspace', run: backspaceAtTableBoundary }])),
  ];
}
