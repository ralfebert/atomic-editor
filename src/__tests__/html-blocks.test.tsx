import { describe, expect, it, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EditorView } from '@codemirror/view';
import { AtomicCodeMirrorEditor } from '../AtomicCodeMirrorEditor';

const mounts: { host: HTMLElement; root: Root }[] = [];

function mount(markdown: string): { host: HTMLElement; view: EditorView } {
  const host = document.createElement('div');
  host.style.width = '600px';
  host.style.height = '400px';
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(<AtomicCodeMirrorEditor markdownSource={markdown} />);
  });
  mounts.push({ host, root });
  const view = EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)!;
  return { host, view };
}

afterEach(() => {
  for (const m of mounts.splice(0)) {
    act(() => m.root.unmount());
    m.host.remove();
  }
});

const DOC = `Intro

<div style="color: var(--text-muted)" onclick="alert(1)"><b>Bold</b> <a href="javascript:alert(2)">x</a><script>window.ran = true</script></div>

After`;

describe('htmlBlocks', () => {
  it('renders a top-level HTML block, cleaned, instead of its source', () => {
    const { host, view } = mount(DOC);
    act(() => view.dispatch({ selection: { anchor: 0 } }));

    const block = host.querySelector<HTMLElement>('.cm-atomic-html-block');
    expect(block).not.toBeNull();
    const div = block!.querySelector('div')!;
    expect(div.getAttribute('style')).toBe('color: var(--text-muted)');
    expect(div.hasAttribute('onclick')).toBe(false);
    expect(block!.querySelector('b')?.textContent).toBe('Bold');
    expect(block!.querySelector('a')?.hasAttribute('href')).toBe(false);
    expect(block!.querySelector('script')).toBeNull();
    expect(host.querySelector('.cm-content')?.textContent).not.toContain('<div');
    expect(view.state.doc.toString()).toBe(DOC);
  });

  it('shows the source while the selection is in the block', () => {
    const { host, view } = mount(DOC);
    act(() => view.dispatch({ selection: { anchor: DOC.indexOf('<b>') } }));

    expect(host.querySelector('.cm-atomic-html-block')).toBeNull();
    expect(host.querySelector('.cm-content')?.textContent).toContain('<b>Bold</b>');

    act(() => view.dispatch({ selection: { anchor: DOC.length } }));
    expect(host.querySelector('.cm-atomic-html-block')).not.toBeNull();
  });

  it('leaves HTML in lists and inline HTML as source', () => {
    const { host, view } = mount('- <div>in a list</div>\n\nText with <b>inline</b> HTML\n');
    act(() => view.dispatch({ selection: { anchor: view.state.doc.length } }));

    expect(host.querySelector('.cm-atomic-html-block')).toBeNull();
  });
});
