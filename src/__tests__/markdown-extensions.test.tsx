import { describe, expect, it, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { MarkdownConfig } from '@lezer/markdown';
import { AtomicCodeMirrorEditor } from '../AtomicCodeMirrorEditor';

const mounts: { host: HTMLElement; root: Root }[] = [];

afterEach(() => {
  for (const m of mounts.splice(0)) {
    act(() => m.root.unmount());
    m.host.remove();
  }
});

// Bare `note:…` URLs as autolinks.
const noteLinks: MarkdownConfig = {
  parseInline: [
    {
      name: 'NoteAutolink',
      parse(cx, _next, pos) {
        if (cx.slice(pos, pos + 5) !== 'note:') return -1;
        let end = pos + 5;
        while (end < cx.end && !/\s/.test(cx.slice(end, end + 1))) end++;
        return cx.addElement(cx.elt('URL', pos, end));
      },
    },
  ],
};

describe('markdownExtensions', () => {
  it('extends the parser: a URL node is shown as a link', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    mounts.push({ host, root });
    act(() => {
      root.render(<AtomicCodeMirrorEditor markdownSource={'Intro\n\nOpen note:abc now'} markdownExtensions={[noteLinks]} />);
    });

    const links = [...host.querySelectorAll('.cm-atomic-link')].map((el) => el.textContent);
    expect(links).toEqual(['note:abc']);
  });
});
