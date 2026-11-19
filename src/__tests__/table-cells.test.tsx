import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { runScopeHandlers, EditorView } from '@codemirror/view';
import { AtomicCodeMirrorEditor } from '../AtomicCodeMirrorEditor';
import { wikiLinks } from '../wiki-links';

const mounts: { host: HTMLElement; root: Root }[] = [];

afterEach(() => {
  for (const { host, root } of mounts.splice(0)) {
    act(() => root.unmount());
    host.remove();
  }
});

function mount(markdown: string): { host: HTMLElement; main: EditorView } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const links = wikiLinks({
    resolve: async (target) => ({
      target,
      label: target.toUpperCase(),
      status: 'resolved',
      imageUrl: target.endsWith('.png') ? `https://img.test/${target}` : undefined,
    }),
  });
  act(() => {
    root.render(<AtomicCodeMirrorEditor markdownSource={markdown} extensions={[links]} tableCellExtensions={[links]} />);
  });
  mounts.push({ host, root });
  return { host, main: EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)! };
}

/** Lets microtasks and the wiki-link resolutions run. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Row 0 is the header. */
function cell(host: HTMLElement, row: number, column: number): HTMLElement {
  return host.querySelectorAll('.cm-atomic-table tr')[row].querySelectorAll<HTMLElement>('th, td')[column];
}

function click(target: HTMLElement): void {
  act(() => {
    target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
  });
}

function cellEditor(host: HTMLElement): EditorView | null {
  const dom = host.querySelector<HTMLElement>('.cm-atomic-table-cell-active .cm-editor');
  return dom ? EditorView.findFromDOM(dom) : null;
}

async function press(view: EditorView, key: string): Promise<void> {
  act(() => {
    runScopeHandlers(view, new KeyboardEvent('keydown', { key }), 'editor');
  });
  await settle();
}

const TABLE = ['| A | B |', '| :-- | --: |', '| 1 | 2 |'].join('\n');

describe('table cells', () => {
  it('render inline markdown like the text', async () => {
    const { host } = mount(
      ['| a | b | c | d | e |', '| - | - | - | - | - |', '| **bold** | [[Note]] | ![[pic.png]] | `a\\|b` | see https://x.org |'].join('\n'),
    );
    await settle();
    expect(cell(host, 1, 0).querySelector('.cm-atomic-strong')?.textContent).toBe('bold');
    expect(cell(host, 1, 1).querySelector('.cm-atomic-wiki-link-resolved')?.textContent).toBe('NOTE');
    expect(cell(host, 1, 2).querySelector('img')?.getAttribute('src')).toBe('https://img.test/pic.png');
    expect(cell(host, 1, 3).querySelector('.cm-atomic-inline-code')?.textContent).toBe('a|b');
    expect(cell(host, 1, 4).querySelector<HTMLElement>('.cm-atomic-link')?.dataset.url).toBe('https://x.org');
    expect(cell(host, 1, 4).textContent).toBe('see https://x.org');
  });

  it('take the alignment of their column', () => {
    const { host } = mount(TABLE);
    expect(cell(host, 1, 0).style.textAlign).toBe('left');
    expect(cell(host, 1, 1).style.textAlign).toBe('right');
  });

  it('are edited in an editor of their own that writes into the document', () => {
    const { host, main } = mount(TABLE);
    const table = host.querySelector('.cm-atomic-table');
    click(cell(host, 1, 1));
    const editor = cellEditor(host)!;
    expect(editor.state.doc.toString()).toBe('2');

    act(() => editor.dispatch({ changes: { from: 1, insert: ' **x**' } }));
    expect(main.state.doc.line(3).text).toBe('| 1 | 2 **x** |');
    // The table wasn't rebuilt, the cell is still edited.
    expect(host.querySelector('.cm-atomic-table')).toBe(table);
    expect(cellEditor(host)).toBe(editor);
  });

  it('escape typed pipes and flatten line breaks', () => {
    const { host, main } = mount(TABLE);
    click(cell(host, 1, 0));
    const editor = cellEditor(host)!;
    act(() => editor.dispatch({ changes: { from: 1, insert: 'a|b\nc' }, userEvent: 'input.paste' }));
    expect(main.state.doc.line(3).text).toBe('| 1a\\|b c | 2 |');
    expect(editor.state.selection.main.head).toBe(editor.state.doc.length);
  });

  it('take changes of the document from elsewhere', () => {
    const { host, main } = mount(TABLE);
    click(cell(host, 1, 1));
    const from = main.state.doc.line(3).to - 3;
    act(() => main.dispatch({ changes: { from, to: from + 1, insert: 'two' } }));
    expect(cellEditor(host)?.state.doc.toString()).toBe('two');
  });

  it('move on with Tab, and past the last cell add a row', async () => {
    const { host, main } = mount(TABLE);
    click(cell(host, 0, 1));
    await press(cellEditor(host)!, 'Tab');
    expect(cell(host, 1, 0).classList).toContain('cm-atomic-table-cell-active');
    await press(cellEditor(host)!, 'Tab');
    await press(cellEditor(host)!, 'Tab');
    expect(main.state.doc.line(4).text).toBe('|  |  |');
    expect(cell(host, 2, 0).classList).toContain('cm-atomic-table-cell-active');
  });

  it('leave the table with Escape', async () => {
    const { host, main } = mount(`${TABLE}\n\nafter`);
    click(cell(host, 1, 0));
    await press(cellEditor(host)!, 'Escape');
    expect(cellEditor(host)).toBeNull();
    expect(main.state.selection.main.head).toBe(main.state.doc.line(4).from);
  });
});
