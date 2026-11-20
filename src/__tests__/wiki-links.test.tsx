import { describe, expect, it, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  Compartment,
  EditorState,
  type EditorStateConfig,
  type Extension,
} from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { currentCompletions, startCompletion } from '@codemirror/autocomplete';
import { AtomicCodeMirrorEditor } from '../AtomicCodeMirrorEditor';
import { readOnlyExtension } from '../read-only';
import { wikiLinks } from '../wiki-links';

type Mounted = { host: HTMLElement; root: Root };
const mounts: Mounted[] = [];
const views: EditorView[] = [];

function mount(markdown: string, options: Parameters<typeof wikiLinks>[0] = {}): Mounted {
  const host = document.createElement('div');
  host.style.width = '600px';
  host.style.height = '400px';
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(
      <AtomicCodeMirrorEditor
        markdownSource={markdown}
        extensions={[
          wikiLinks({
            resolve: async (target) => ({ target, label: 'Resolved Target', status: 'resolved' }),
            ...options,
          }),
        ]}
      />,
    );
  });
  const m = { host, root };
  mounts.push(m);
  return m;
}

afterEach(() => {
  for (const m of mounts.splice(0)) {
    act(() => m.root.unmount());
    m.host.remove();
  }
  for (const view of views.splice(0)) {
    const parent = view.dom.parentElement;
    view.destroy();
    parent?.remove();
  }
});

function makeView(
  doc: string,
  extensions: Extension,
  selection?: EditorStateConfig['selection'],
): EditorView {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const view = new EditorView({
    parent: host,
    state: EditorState.create({ doc, extensions, selection }),
  });
  views.push(view);
  return view;
}

describe('wikiLinks', () => {
  it('renders labeled wiki links without exposing the target as visible link text', () => {
    const { host } = mount('Linked atom: [[atom-123|Project Atlas]]');

    const link = host.querySelector<HTMLElement>('.cm-atomic-wiki-link');
    expect(link).not.toBeNull();
    expect(link?.dataset.wikiLinkTarget).toBe('atom-123');
    expect(link?.textContent).toBe('Project Atlas');

    const hiddenSyntax = host.querySelector('.cm-atomic-wiki-link-hidden-syntax');
    expect(hiddenSyntax?.textContent).toContain('atom-123');
  });

  it('leaves inline-code wiki-link text untouched', () => {
    const { host } = mount('Code: `[[atom-123|Project Atlas]]`');

    expect(host.querySelector('.cm-atomic-wiki-link')).toBeNull();
    expect(host.textContent).toContain('[[atom-123|Project Atlas]]');
  });

  it('opens on plain click by default when an opener is configured', () => {
    const onOpen = vi.fn();
    const { host } = mount('Linked atom: [[atom-123|Project Atlas]]', {
      onOpen,
    });

    host.querySelector<HTMLElement>('.cm-atomic-wiki-link')?.click();
    expect(onOpen).toHaveBeenCalledWith('atom-123');
  });

  it('collapses active wiki-link source when reading mode is enabled', () => {
    const doc = 'Before [[atom-123|Project Atlas]] after';
    const readOnly = new Compartment();
    const view = makeView(
      doc,
      [wikiLinks(), readOnly.of(readOnlyExtension(false))],
      { anchor: doc.indexOf('atom-123') + 2 },
    );

    expect(view.dom.querySelector('.cm-atomic-wiki-link-active')).not.toBeNull();

    view.dispatch({
      effects: readOnly.reconfigure(readOnlyExtension(true)),
    });

    expect(view.dom.querySelector('.cm-atomic-wiki-link-active')).toBeNull();
    expect(
      view.dom.querySelector<HTMLElement>('.cm-atomic-wiki-link')?.textContent,
    ).toBe('Project Atlas');
  });

  it('can require modifier-click for opening', () => {
    const onOpen = vi.fn();
    const { host } = mount('Linked atom: [[atom-123|Project Atlas]]', {
      onOpen,
      openOnClick: false,
    });

    host.querySelector<HTMLElement>('.cm-atomic-wiki-link')?.click();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('does not resolve a bare wiki link while the cursor is inside it', () => {
    const resolve = vi.fn(async (target: string) => ({ target, label: 'Resolved Target', status: 'resolved' as const }));
    const cursorInsideTarget = 'Draft: [['.length + 2;
    const view = makeView(
      'Draft: [[atom-123]]',
      [wikiLinks({ resolve })],
      { anchor: cursorInsideTarget },
    );

    expect(resolve).not.toHaveBeenCalled();

    view.dispatch({ selection: { anchor: view.state.doc.length } });

    expect(resolve).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledWith('atom-123');
  });

  it('does not resolve or decorate bare links rejected by the resolver policy', () => {
    const resolve = vi.fn(async (target: string) => ({ target, label: 'Resolved Target', status: 'resolved' as const }));
    const view = makeView('Draft: [[not-an-atom-id]]', [
      wikiLinks({
        resolve,
        shouldResolve: () => false,
      }),
    ]);

    expect(resolve).not.toHaveBeenCalled();
    expect(view.dom.querySelector('.cm-atomic-wiki-link')).toBeNull();
    expect(view.dom.textContent).toContain('[[not-an-atom-id]]');
  });

  describe('image embeds', () => {
    const resolveImage = async (target: string) => ({
      target,
      label: target,
      status: 'resolved' as const,
      imageUrl: target.endsWith('.png') ? `vault://${target}` : undefined,
    });

    async function settle() {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    it('renders an image block below the line and hides the source', async () => {
      const view = makeView('Intro\n![[pics/cat.png]]\nAfter', [wikiLinks({ resolve: resolveImage })]);
      await settle();

      const image = view.dom.querySelector<HTMLImageElement>('.cm-atomic-image img');
      expect(image?.getAttribute('src')).toBe('vault://pics/cat.png');
      expect(image?.alt).toBe('pics/cat.png');
      const hidden = view.dom.querySelector('.cm-atomic-wiki-link-hidden-syntax');
      expect(hidden?.textContent).toBe('![[pics/cat.png]]');
      expect(view.state.doc.toString()).toBe('Intro\n![[pics/cat.png]]\nAfter');
    });

    it('resolves embeds with a size and uses it neither as label nor link', async () => {
      const resolve = vi.fn(resolveImage);
      const view = makeView('![[cat.png|300]] and ![[other.png]]', [wikiLinks({ resolve })]);
      await settle();

      expect(resolve).toHaveBeenCalledWith('cat.png');
      expect([...view.dom.querySelectorAll<HTMLImageElement>('.cm-atomic-image img')].map((img) => img.getAttribute('src')))
        .toEqual(['vault://cat.png', 'vault://other.png']);
      expect(view.dom.querySelector('.cm-atomic-wiki-link')).toBeNull();
    });

    it('shows the source while the cursor is in it, and keeps the image', async () => {
      const view = makeView('![[cat.png]]\n', [wikiLinks({ resolve: resolveImage })]);
      await settle();
      view.dispatch({ selection: { anchor: 4 } });

      const active = view.dom.querySelector('.cm-atomic-wiki-link-active');
      expect(active?.textContent).toBe('![[cat.png]]');
      expect(view.dom.querySelector('.cm-atomic-image img')).not.toBeNull();
    });

    it('renders embeds of other files as links', async () => {
      const view = makeView('![[Some Note]]', [wikiLinks({ resolve: resolveImage })]);
      await settle();

      expect(view.dom.querySelector('.cm-atomic-image')).toBeNull();
      expect(view.dom.querySelector<HTMLElement>('.cm-atomic-wiki-link')?.textContent).toBe('Some Note');
    });
  });

  it('reveals a rendered bare link before backspacing through it', () => {
    const doc = 'Before [[missing-target]] after';
    const view = makeView(
      doc,
      [
        wikiLinks({
          resolve: async (target) => ({ target, label: 'Missing atom', status: 'missing' }),
        }),
      ],
      { anchor: 'Before [[missing-target]]'.length },
    );

    const event = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
    const dispatched = view.contentDOM.dispatchEvent(event);

    expect(dispatched).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
    expect(view.state.selection.main.head).toBe('Before [[missing-target'.length);
  });

  it('asks for suggestions again while typing when the list was cut off', async () => {
    const notes = Array.from({ length: 20 }, (_, i) => `Note ${i + 1}`);
    const suggest = vi.fn(async (query: string) =>
      notes.filter((note) => note.includes(query)).map((note) => ({ target: note, label: note })),
    );
    const view = makeView('[[', [wikiLinks({ suggest, maxSuggestions: 3, debounceMs: 0 })], { anchor: 2 });
    const labels = async (expected: string[]) => {
      await vi.waitFor(() => expect(currentCompletions(view.state).map((c) => c.label)).toEqual(expected));
    };

    startCompletion(view);
    await labels(['Note 1', 'Note 2', 'Note 3']);
    view.dispatch({ changes: { from: 2, insert: '17' }, selection: { anchor: 4 }, userEvent: 'input.type' });
    await labels(['Note 17']);
    expect(suggest).toHaveBeenLastCalledWith('17');
  });
});
