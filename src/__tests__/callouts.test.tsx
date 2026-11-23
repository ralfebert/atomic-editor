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

const lines = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('.cm-line')];

describe('callouts', () => {
  it('renders a callout as a box with the icon instead of the marker', () => {
    const doc = 'Intro\n\n> [!info] Kontext\n> Body text.\n\nAfter';
    const { host, view } = mount(doc);

    const callout = lines(host).filter((line) => line.classList.contains('cm-atomic-callout'));
    expect(callout.map((line) => line.textContent)).toEqual(['Kontext', 'Body text.']);
    expect(callout[0].classList.contains('cm-atomic-callout-title')).toBe(true);
    expect(callout[1].classList.contains('cm-atomic-callout-last')).toBe(true);
    expect(callout[0].style.getPropertyValue('--atomic-callout-color')).toBe('8, 109, 221');
    expect(callout[0].querySelector('.cm-atomic-callout-icon svg')).not.toBeNull();
    expect(callout[0].querySelector('.cm-atomic-link')).toBeNull();
    expect(view.state.doc.toString()).toBe(doc);
  });

  it('shows the type as title without one, foldable and unknown types', () => {
    const { host } = mount('> [!WARNING]-\n> Body\n\n> [!custom] Own');

    const titles = lines(host).filter((line) => line.classList.contains('cm-atomic-callout-title'));
    expect(titles.map((line) => line.textContent)).toEqual(['Warning', 'Own']);
    expect(titles[0].style.getPropertyValue('--atomic-callout-color')).toBe('236, 117, 0');
    expect(titles[1].style.getPropertyValue('--atomic-callout-color')).toBe('8, 109, 221');
  });

  it('leaves quotes alone without the marker on their first line', () => {
    const { host } = mount('> Quote\n> [!info] not a callout\n\n[!info] text');

    expect(host.querySelector('.cm-atomic-callout')).toBeNull();
    expect(host.querySelector('.cm-content')?.textContent).toContain('[!info] text');
  });

  it('shows the marker as source while its line is active', () => {
    const doc = '> [!tip] Title\n> Body';
    const { host, view } = mount(doc);
    Object.defineProperty(view, 'hasFocus', { get: () => true });
    act(() => view.dispatch({ selection: { anchor: doc.indexOf('Title') } }));

    expect(lines(host)[0].textContent).toBe('> [!tip] Title');
    expect(host.querySelector('.cm-atomic-callout-icon')).toBeNull();
  });
});
