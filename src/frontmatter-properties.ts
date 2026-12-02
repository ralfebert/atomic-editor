// Obsidian-style Properties widget for YAML frontmatter.
//
// The `Frontmatter` node (see ./frontmatter.ts) is replaced with a
// block widget rendering a key/value grid: in-place editing, add /
// remove rows, list values as chips, and an "edit as source" toggle
// that reveals the raw YAML (styled by inline-preview's fallback).
//
// Follows ./table-widget.ts architecturally — StateField-provided
// Decoration.replace, structure-only widget equality so the DOM (and
// caret) survives per-keystroke rebuilds, IME-safe contenteditable
// cells — with one deliberate difference: table edits re-serialize the
// whole table range, but a property edit replaces only the source of
// the edited key or value. Frontmatter is metadata consumers diff
// against; editing one value must never rewrite the bytes of a
// neighboring property, a comment or a blank line.
//
// The block is parsed with the `yaml` package, which gives every node
// its source range. Scalars (plain, quoted, block `|` / `>`) are
// editable text cells, sequences of scalars are chips; values the grid
// can't represent (nested maps, anchors, aliases, tags) show their YAML
// source read-only — the `{ }` toggle edits them. The whole block falls
// back to the raw styled text only when it isn't a valid YAML mapping
// or the closing fence is missing.
import { syntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  Prec,
  StateEffect,
  StateField,
  Transaction,
} from '@codemirror/state';
import type { EditorState, Extension, Range } from '@codemirror/state';
import { Decoration, EditorView, keymap, WidgetType } from '@codemirror/view';
import type { DecorationSet } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { Document, isMap, isScalar, isSeq, parseDocument, Pair, Scalar, YAMLMap, YAMLSeq } from 'yaml';
import type { Node as YamlNode, ToStringOptions } from 'yaml';

// ---- model ----------------------------------------------------------

type RowKind = 'scalar' | 'list' | 'source';

interface PropertyRow {
  key: string;
  kind: RowKind;
  /** scalar: the value as shown and edited (plain scalars as written,
   * quoted and block scalars decoded); source: the value's YAML. */
  text: string;
  /** list: the items as shown. */
  items: string[];
  /** The parsed value, the base an edit is serialized from (keeps the
   * quoting / block style of the original). */
  value: YamlNode | null;
  /** Absolute doc offsets: start and end of the key, end of the value
   * (trailing blanks and line breaks excluded). */
  from: number;
  keyTo: number;
  to: number;
}

interface FrontmatterModel {
  rows: PropertyRow[];
}

const CLOSE_FENCE = /^---[ \t]*$/;

// Duplicate keys stay editable (renaming one key into another
// mid-typing must not drop the grid).
const PARSE_OPTIONS = { uniqueKeys: false } as const;

/** Shown text of a scalar: plain scalars as written (`8`, `true`,
 * `2026-12-02`), all others as their string value. */
function scalarText(node: Scalar): string {
  if (node.type === 'PLAIN') return node.source ?? String(node.value ?? '');
  return String(node.value ?? '');
}

function isEditableScalar(node: unknown): node is Scalar {
  return isScalar(node) && !node.tag && !node.anchor;
}

function trimEndOffset(text: string, from: number, to: number): number {
  while (to > from && /\s/.test(text[to - 1])) to--;
  return to;
}

function parseRow(pair: Pair, text: string, base: number): PropertyRow | null {
  const key = pair.key;
  // Keys the grid can't show as one line of text — complex, tagged or
  // block keys — make the whole block fall back to raw text.
  if (!isEditableScalar(key) || !key.range) return null;
  if (key.type === 'BLOCK_LITERAL' || key.type === 'BLOCK_FOLDED') return null;
  const keyText = String(key.value);
  const from = base + key.range[0];
  const keyTo = base + key.range[1];
  const value = pair.value as YamlNode | null;
  const valueTo = value?.range ? trimEndOffset(text, value.range[0], value.range[1]) : key.range[1];
  const to = Math.max(keyTo, base + valueTo);
  const row = { key: keyText, value, from, keyTo, to, items: [] as string[] };

  if (value === null || isEditableScalar(value)) {
    return { ...row, kind: 'scalar', text: value ? scalarText(value) : '' };
  }
  if (
    isSeq(value) &&
    !value.tag &&
    !value.anchor &&
    value.items.every(
      (item) =>
        isEditableScalar(item) && item.type !== 'BLOCK_LITERAL' && item.type !== 'BLOCK_FOLDED',
    )
  ) {
    return { ...row, kind: 'list', text: '', items: (value.items as Scalar[]).map(scalarText) };
  }
  // Everything after the colon, e.g. a nested map on the next lines.
  const source = text
    .slice(key.range[1], valueTo)
    .replace(/^[ \t]*:[ \t]*/, '')
    .replace(/^\r?\n/, '');
  return { ...row, kind: 'source', text: source };
}

function parseModel(state: EditorState, node: SyntaxNode): FrontmatterModel | null {
  const doc = state.doc;
  const startLine = doc.lineAt(node.from);
  const endLine = doc.lineAt(node.to);
  // Unclosed frontmatter (parser ran to EOF) has no closing fence —
  // the user is mid-typing; leave the raw text alone.
  if (startLine.number === endLine.number) return null;
  if (!CLOSE_FENCE.test(endLine.text)) return null;
  const base = startLine.to + 1;
  const text = doc.sliceString(base, endLine.from);
  const yaml = parseDocument(text, PARSE_OPTIONS);
  if (yaml.errors.length > 0) return null;
  if (yaml.contents === null) return { rows: [] };
  if (!isMap(yaml.contents) || yaml.contents.flow) return null;
  const rows: PropertyRow[] = [];
  for (const pair of yaml.contents.items) {
    const row = parseRow(pair as Pair, text, base);
    if (!row) return null;
    rows.push(row);
  }
  return { rows };
}

// ---- serialization --------------------------------------------------

// No line folding, `[a, b]` without padding: what a person would type.
const STRINGIFY: ToStringOptions = { lineWidth: 0, flowCollectionPadding: false };

function serializeKey(key: string): string {
  return new Document(new Scalar(key)).toString(STRINGIFY).trimEnd();
}

/** The value part of `key: value` — everything after the key, colon
 * included — as `yaml` writes the pair. */
function serializeValue(key: string, value: YamlNode | null): string {
  if (value === null) return ':';
  const doc = new Document();
  const map = new YAMLMap();
  map.items.push(new Pair(new Scalar(key), value));
  doc.contents = map;
  return doc.toString(STRINGIFY).trimEnd().slice(serializeKey(key).length);
}

/** A scalar for edited text, in the style of the value it replaces. */
function scalarFor(text: string, previous: YamlNode | null): Scalar | null {
  const type = isScalar(previous) ? previous.type : undefined;
  if (text === '') return null;
  if (type === 'BLOCK_LITERAL' || type === 'BLOCK_FOLDED') {
    const node = new Scalar(text);
    node.type = type;
    return node;
  }
  if (text.includes('\n')) {
    const node = new Scalar(text);
    node.type = 'BLOCK_LITERAL';
    return node;
  }
  if (type === 'QUOTE_DOUBLE' || type === 'QUOTE_SINGLE') {
    const node = new Scalar(text);
    node.type = type;
    return node;
  }
  // Plain: written as typed if it reads back as that plain scalar, so
  // numbers, booleans and dates stay what they are; anything else
  // becomes a (quoted, if necessary) string.
  const parsed = parseDocument(text);
  if (
    parsed.errors.length === 0 &&
    isScalar(parsed.contents) &&
    parsed.contents.type === 'PLAIN' &&
    parsed.contents.source === text
  ) {
    return parsed.contents;
  }
  return new Scalar(text);
}

/** A sequence for edited chips; unchanged items keep their node. */
function seqFor(items: string[], previous: YamlNode | null): YAMLSeq {
  const seq = new YAMLSeq();
  const old = isSeq(previous) ? [...(previous.items as Scalar[])] : [];
  seq.flow = isSeq(previous) ? !!previous.flow : true;
  seq.items = items.map((item) => {
    const index = old.findIndex((node) => scalarText(node) === item);
    return index >= 0 ? old.splice(index, 1)[0] : (scalarFor(item, null) ?? new Scalar(item));
  });
  return seq;
}

// Colons and line breaks in a key are almost certainly typos; leading
// `#`/`-`/space would read as a comment or a list item.
function sanitizeKey(raw: string): string {
  return raw.replace(/[:\n\r]/g, '').replace(/^[\s#-]+/, '').trimEnd();
}

// ---- doc access -----------------------------------------------------

function findFrontmatterNode(state: EditorState): SyntaxNode | null {
  return syntaxTree(state).topNode.getChild('Frontmatter');
}

function currentRow(state: EditorState, index: number): PropertyRow | null {
  const node = findFrontmatterNode(state);
  if (!node) return null;
  return parseModel(state, node)?.rows[index] ?? null;
}

/** Replace the source of a row's key or of its value (`: …`). */
function commitRow(
  view: EditorView,
  index: number,
  part: 'key' | 'value',
  serialize: (row: PropertyRow) => string,
): void {
  const row = currentRow(view.state, index);
  if (!row) return;
  const from = part === 'key' ? row.from : row.keyTo;
  const to = part === 'key' ? row.keyTo : row.to;
  const text = serialize(row);
  if (view.state.sliceDoc(from, to) === text) return;
  view.dispatch({
    changes: { from, to, insert: text },
    // Coalesce consecutive keystrokes into one undo step (mirrors the
    // table widget's cell-edit tagging).
    annotations: Transaction.userEvent.of('input.type'),
  });
}

// ---- raw-mode toggle ------------------------------------------------

const setRawMode = StateEffect.define<boolean>();

const rawModeField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setRawMode)) return effect.value;
    }
    return value;
  },
});

// ---- widgets --------------------------------------------------------

class PropertiesWidget extends WidgetType {
  constructor(readonly model: FrontmatterModel) {
    super();
  }

  // Structure-only equality: same row count and same kind per row means
  // CM6 keeps the existing DOM, which is what lets the caret survive the
  // rebuild that follows every commit. Keys and editable values are NOT
  // compared — the DOM already shows what the user typed. Read-only
  // source values are, as only the `{ }` mode changes them.
  eq(other: PropertiesWidget): boolean {
    if (other.model.rows.length !== this.model.rows.length) return false;
    for (let i = 0; i < this.model.rows.length; i++) {
      const a = this.model.rows[i];
      const b = other.model.rows[i];
      if (a.kind !== b.kind) return false;
      if (a.kind === 'source' && a.text !== b.text) return false;
    }
    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-atomic-fm';
    wrap.setAttribute('contenteditable', 'false');

    const header = document.createElement('div');
    header.className = 'cm-atomic-fm-header';
    const title = document.createElement('span');
    title.className = 'cm-atomic-fm-title';
    title.textContent = 'Properties';
    header.appendChild(title);
    header.appendChild(makeSourceButton(view));
    wrap.appendChild(header);

    const grid = document.createElement('div');
    grid.className = 'cm-atomic-fm-grid';
    this.model.rows.forEach((row, i) => grid.appendChild(makeRow(view, row, i)));
    wrap.appendChild(grid);

    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'cm-atomic-fm-add';
    add.textContent = '+ Add property';
    add.addEventListener('click', () => addProperty(view, this.model));
    wrap.appendChild(add);

    return wrap;
  }
}

// Raw mode replaces the grid with the styled YAML text; this pill above
// the block is the way back.
class PropertiesPillWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'cm-atomic-fm-pill';
    pill.textContent = '⚙ Properties';
    pill.title = 'Show properties editor';
    pill.addEventListener('click', () => {
      view.dispatch({ effects: setRawMode.of(false) });
    });
    return pill;
  }
}

const PROPERTIES_PILL = new PropertiesPillWidget();

function makeSourceButton(view: EditorView): HTMLElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'cm-atomic-fm-src';
  btn.textContent = '{ }';
  btn.title = 'Edit as YAML source';
  btn.addEventListener('click', () => {
    view.dispatch({ effects: setRawMode.of(true) });
  });
  return btn;
}

// ---- editable cells (mirrors table-widget's makeCell contract) ------

// Text of a cell; line breaks the browser inserted as `<br>` or `<div>`
// count as `\n`.
function cellText(el: HTMLElement): string {
  let text = '';
  el.childNodes.forEach((child) => {
    if (child.nodeType === Node.TEXT_NODE) {
      text += child.textContent ?? '';
    } else if (child.nodeName === 'BR') {
      text += '\n';
    } else if (child instanceof HTMLElement) {
      if (text !== '' && !text.endsWith('\n')) text += '\n';
      text += cellText(child);
    }
  });
  return text;
}

/** Multi-line cells take line breaks with Shift-Enter. */
function makeEditable(
  className: string,
  text: string,
  commit: (el: HTMLElement) => void,
  multiline = false,
): HTMLElement {
  const el = document.createElement('div');
  el.className = className;
  el.contentEditable = multiline ? 'plaintext-only' : 'true';
  el.spellcheck = false;
  el.textContent = text;

  // IME / dead-key composition: committing mid-composition dispatches a
  // doc change whose widget rebuild would cancel the session. Suppress
  // until compositionend, then commit once.
  let composing = false;
  el.addEventListener('compositionstart', () => {
    composing = true;
  });
  el.addEventListener('compositionend', () => {
    composing = false;
    commit(el);
  });
  el.addEventListener('input', (event) => {
    if (composing || (event as InputEvent).isComposing) return;
    commit(el);
  });

  // Paste as plain text, flattened to one line unless multi-line.
  el.addEventListener('paste', (event) => {
    event.preventDefault();
    const plain = event.clipboardData?.getData('text/plain') ?? '';
    const pasted = multiline ? plain.replace(/\r\n?/g, '\n') : plain.replace(/\s+/g, ' ').trim();
    const sel = el.ownerDocument.defaultView?.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    range.deleteContents();
    range.insertNode(document.createTextNode(pasted));
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    commit(el);
  });

  // Enter advances to the next editable cell in the grid; Shift-Enter
  // in a multi-line cell is the browser's line break.
  el.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    if (multiline && event.shiftKey) return;
    event.preventDefault();
    const widget = el.closest<HTMLElement>('.cm-atomic-fm');
    if (!widget) return;
    const cells = Array.from(
      widget.querySelectorAll<HTMLElement>(
        '[contenteditable="true"], [contenteditable="plaintext-only"], .cm-atomic-fm-chip-input',
      ),
    );
    const next = cells[cells.indexOf(el) + 1];
    next?.focus();
  });

  return el;
}

function makeRow(view: EditorView, row: PropertyRow, index: number): HTMLElement {
  const rowEl = document.createElement('div');
  rowEl.className = 'cm-atomic-fm-row';
  rowEl.dataset.index = String(index);
  rowEl.dataset.key = row.key;

  const commitKey = () => {
    const key = sanitizeKey(keyEl.textContent ?? '');
    if (key === '') return; // resynced on blur below
    rowEl.dataset.key = key;
    commitRow(view, index, 'key', () => serializeKey(key));
  };

  const commitValue = () => {
    commitRow(view, index, 'value', (current) => {
      if (row.kind === 'list') {
        const items = Array.from(rowEl.querySelectorAll<HTMLElement>('.cm-atomic-fm-chip')).map(
          (chip) => chip.dataset.item ?? '',
        );
        return serializeValue(current.key, seqFor(items, current.value));
      }
      const valueEl = rowEl.querySelector<HTMLElement>('.cm-atomic-fm-scalar');
      const text = valueEl ? cellText(valueEl).trim() : '';
      return serializeValue(current.key, scalarFor(text, current.value));
    });
  };

  const keyEl = makeEditable('cm-atomic-fm-key', row.key, commitKey);
  // An emptied key can't serialize (`: value` isn't a property line);
  // no commit fires while empty, and blur restores the last good key
  // so the DOM and doc can't drift.
  keyEl.addEventListener('blur', () => {
    if (sanitizeKey(keyEl.textContent ?? '') === '') {
      keyEl.textContent = rowEl.dataset.key ?? '';
    }
  });
  rowEl.appendChild(keyEl);

  const valueWrap = document.createElement('div');
  valueWrap.className = 'cm-atomic-fm-value';
  if (row.kind === 'list') {
    renderChips(valueWrap, row.items, commitValue);
  } else if (row.kind === 'scalar') {
    valueWrap.appendChild(makeEditable('cm-atomic-fm-scalar', row.text, commitValue, true));
  } else {
    const source = document.createElement('div');
    source.className = 'cm-atomic-fm-source';
    source.textContent = row.text;
    source.title = 'Edit as YAML source ({ })';
    valueWrap.appendChild(source);
  }
  rowEl.appendChild(valueWrap);

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'cm-atomic-fm-remove';
  remove.textContent = '×';
  remove.title = 'Remove property';
  remove.addEventListener('click', () => {
    const current = currentRow(view.state, index);
    if (!current) return;
    // Delete the property's lines including the trailing line break.
    const doc = view.state.doc;
    const from = doc.lineAt(current.from).from;
    const to = doc.lineAt(current.to).to;
    view.dispatch({
      changes: { from, to: Math.min(to + 1, doc.length) },
      annotations: Transaction.userEvent.of('delete'),
    });
  });
  rowEl.appendChild(remove);

  return rowEl;
}

function renderChips(
  valueWrap: HTMLElement,
  items: string[],
  commitFromDom: () => void,
): void {
  valueWrap.replaceChildren();
  valueWrap.classList.add('cm-atomic-fm-chips');
  for (const item of items) {
    const chip = document.createElement('span');
    chip.className = 'cm-atomic-fm-chip';
    chip.dataset.item = item;
    const label = document.createElement('span');
    label.textContent = item;
    chip.appendChild(label);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'cm-atomic-fm-chip-x';
    x.textContent = '×';
    x.title = 'Remove';
    x.addEventListener('click', () => {
      chip.remove();
      commitFromDom();
    });
    chip.appendChild(x);
    valueWrap.appendChild(chip);
  }
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'cm-atomic-fm-chip-input';
  input.placeholder = '+';
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      const text = input.value.trim();
      if (text === '') return;
      const chip = document.createElement('span');
      chip.className = 'cm-atomic-fm-chip';
      chip.dataset.item = text;
      valueWrap.insertBefore(chip, input);
      input.value = '';
      commitFromDom();
    } else if (event.key === 'Backspace' && input.value === '') {
      const chips = valueWrap.querySelectorAll('.cm-atomic-fm-chip');
      const last = chips[chips.length - 1];
      if (last) {
        last.remove();
        commitFromDom();
      }
    }
  });
  valueWrap.appendChild(input);
}

function addProperty(view: EditorView, model: FrontmatterModel): void {
  const node = findFrontmatterNode(view.state);
  if (!node) return;
  const endLine = view.state.doc.lineAt(node.to);
  const taken = new Set(model.rows.map((r) => r.key));
  let key = 'property';
  for (let n = 1; taken.has(key); n++) key = `property-${n}`;
  view.dispatch({
    changes: { from: endLine.from, insert: `${key}:\n` },
    annotations: Transaction.userEvent.of('input'),
  });
  // Focus the new row's key cell once the rebuilt widget is in the DOM.
  // Double rAF for the same reason the table widget uses one: the first
  // fires after CM6 processes the dispatch, the second after layout.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const rows = view.dom.querySelectorAll<HTMLElement>('.cm-atomic-fm-row');
      const keyEl = rows[rows.length - 1]?.querySelector<HTMLElement>('.cm-atomic-fm-key');
      keyEl?.focus();
    });
  });
}

// ---- state field ----------------------------------------------------

function buildDecorations(state: EditorState): DecorationSet {
  const node = findFrontmatterNode(state);
  if (!node) return Decoration.none;
  const model = parseModel(state, node);
  if (!model) return Decoration.none;

  if (state.field(rawModeField, false)) {
    // Raw mode: leave the styled YAML text visible, add the way back.
    return Decoration.set([
      Decoration.widget({ widget: PROPERTIES_PILL, block: true, side: -1 }).range(0),
    ]);
  }

  const endLine = state.doc.lineAt(node.to);
  const ranges: Range<Decoration>[] = [
    Decoration.replace({ widget: new PropertiesWidget(model), block: true }).range(
      0,
      endLine.to,
    ),
  ];
  return Decoration.set(ranges);
}

// Frontmatter lives at the top of the document, so only changes that
// touch (or precede) the block — plus one line of slack for edits that
// merge the following line into it — can affect the widget.
function changeAffectsFrontmatter(tr: Transaction, prevEnd: number): boolean {
  let affected = false;
  tr.changes.iterChanges((fromA) => {
    if (fromA <= prevEnd + 1) affected = true;
  });
  return affected;
}

const frontmatterField = StateField.define<DecorationSet>({
  create: (state) => buildDecorations(state),
  update(deco, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setRawMode)) return buildDecorations(tr.state);
    }
    if (!tr.docChanged) return deco;
    let prevEnd = 0;
    deco.between(0, tr.startState.doc.length, (_from, to) => {
      prevEnd = Math.max(prevEnd, to);
      return false;
    });
    // No widget yet: any edit near the doc start could create one.
    if (prevEnd === 0) {
      const node = findFrontmatterNode(tr.startState);
      prevEnd = node ? tr.startState.doc.lineAt(node.to).to : tr.startState.doc.lineAt(0).to;
    }
    if (!changeAffectsFrontmatter(tr, prevEnd)) return deco.map(tr.changes);
    return buildDecorations(tr.state);
  },
  provide: (f) => EditorView.decorations.from(f),
});

// Backspace with the cursor at the start of the line directly after the
// widget would silently eat the closing fence's newline (and then the
// fence itself), un-closing the frontmatter. Select the block instead —
// a second Backspace then deletes it whole. Mirrors the table widget's
// boundary handling.
function backspaceAtFrontmatterBoundary(view: EditorView): boolean {
  const sel = view.state.selection.main;
  if (!sel.empty) return false;
  if (view.state.field(rawModeField, false)) return false;
  const node = findFrontmatterNode(view.state);
  if (!node) return false;
  const model = parseModel(view.state, node);
  if (!model) return false;
  const endLine = view.state.doc.lineAt(node.to);
  if (sel.head !== endLine.to + 1) return false;
  view.dispatch({ selection: EditorSelection.range(0, endLine.to) });
  return true;
}

export function frontmatterProperties(): Extension {
  return [
    rawModeField,
    frontmatterField,
    Prec.high(keymap.of([{ key: 'Backspace', run: backspaceAtFrontmatterBoundary }])),
  ];
}
