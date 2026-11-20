import { describe, expect, it, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EditorView } from '@codemirror/view';
import { AtomicCodeMirrorEditor } from '../AtomicCodeMirrorEditor';
import { codeBlockRenderers } from '../code-block-renderers';

const mounts: { host: HTMLElement; root: Root }[] = [];

const renderers = codeBlockRenderers({
  demo: (code, container) => {
    container.textContent = `rendered: ${code}`;
  },
  broken: async () => {
    throw new Error('Parse error on line 1');
  },
});

function mount(markdown: string, readOnly = false): { host: HTMLElement; view: EditorView } {
  const host = document.createElement('div');
  host.style.width = '600px';
  host.style.height = '400px';
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(<AtomicCodeMirrorEditor markdownSource={markdown} extensions={[renderers]} readOnly={readOnly} />);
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

const DOC = 'Intro\n\n```Demo\nA --> B\n```\n\n```js\nlet x\n```\n\nAfter';

describe('codeBlockRenderers', () => {
  it('renders a fenced block of a registered language instead of its source', async () => {
    const { host, view } = mount(DOC);
    act(() => view.dispatch({ selection: { anchor: 0 } }));
    await act(async () => {});

    const blocks = host.querySelectorAll<HTMLElement>('.cm-atomic-rendered-code');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].dataset.language).toBe('demo');
    expect(blocks[0].textContent).toBe('rendered: A --> B');
    expect(host.querySelector('.cm-content')?.textContent).not.toContain('```Demo');
    expect(host.querySelector('.cm-content')?.textContent).toContain('let x');
    expect(view.state.doc.toString()).toBe(DOC);
  });

  it('shows the source while the selection is in the block', () => {
    const { host, view } = mount(DOC);
    act(() => view.dispatch({ selection: { anchor: DOC.indexOf('A -->') } }));

    expect(host.querySelector('.cm-atomic-rendered-code')).toBeNull();
    expect(host.querySelector('.cm-content')?.textContent).toContain('A --> B');

    act(() => view.dispatch({ selection: { anchor: DOC.length } }));
    expect(host.querySelector('.cm-atomic-rendered-code')).not.toBeNull();
  });

  it('stays rendered in read-only mode', () => {
    const { host, view } = mount(DOC, true);
    act(() => view.dispatch({ selection: { anchor: DOC.indexOf('A -->') } }));

    expect(host.querySelector('.cm-atomic-rendered-code')).not.toBeNull();
  });

  it('shows the message when rendering fails', async () => {
    const { host, view } = mount('```broken\nx\n```\n\nAfter');
    act(() => view.dispatch({ selection: { anchor: view.state.doc.length } }));
    await act(async () => {});

    const block = host.querySelector('.cm-atomic-rendered-code-error');
    expect(block?.textContent).toBe('Parse error on line 1');
  });

  it('leaves fenced code in lists as source', () => {
    const { host, view } = mount('- item\n\n  ```demo\n  A\n  ```\n\nAfter');
    act(() => view.dispatch({ selection: { anchor: view.state.doc.length } }));

    expect(host.querySelector('.cm-atomic-rendered-code')).toBeNull();
  });
});
