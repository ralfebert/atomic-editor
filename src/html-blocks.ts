// HTML blocks render as their HTML, like Obsidian's live preview: the block's lines are replaced
// by a widget while the selection is outside of them, clicking the widget puts the cursor into
// the block and shows the source. Only top-level blocks (not in lists or quotes).
//
// The HTML is cleaned before it is shown: no scripts, frames or plugins, no event handlers, no
// `javascript:` URLs. Styles stay, they're what HTML in notes is mostly for.

import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { readOnlyFacet } from './read-only';
import { treeGrowthEffect, treeProgressPlugin } from './tree-progress';

type HtmlBlock = { from: number; to: number; html: string };

/** The HTML as an inert fragment without scripts, frames, plugins and event handlers. */
export function sanitizedHtml(html: string): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = html;
  template.content
    .querySelectorAll('script, iframe, frame, object, embed, link, meta, base')
    .forEach((element) => element.remove());
  for (const element of template.content.querySelectorAll('*')) {
    for (const { name, value } of [...element.attributes]) {
      if (name.startsWith('on') || (/(^|:)(href|src|action)$/.test(name) && /^\s*javascript:/i.test(value))) {
        element.removeAttribute(name);
      }
    }
  }
  return template.content;
}

class HtmlBlockWidget extends WidgetType {
  constructor(readonly html: string) {
    super();
  }

  eq(other: HtmlBlockWidget): boolean {
    return other.html === this.html;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-atomic-html-block';
    wrap.append(sanitizedHtml(this.html));
    wrap.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const pos = view.posAtDOM(wrap);
      if (pos < 0) return;
      view.focus();
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: false });
    });
    return wrap;
  }

  ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click';
  }
}

function findBlocks(state: EditorState): HtmlBlock[] {
  const blocks: HtmlBlock[] = [];
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
  const top = tree.topNode.firstChild;
  for (let node = top; node; node = node.nextSibling) {
    if (node.name !== 'HTMLBlock') continue;
    const from = state.doc.lineAt(node.from).from;
    const to = state.doc.lineAt(Math.max(node.from, node.to - 1)).to;
    blocks.push({ from, to, html: state.doc.sliceString(from, to) });
  }
  return blocks;
}

function decorations(state: EditorState, blocks: HtmlBlock[]): DecorationSet {
  const readOnly = state.facet(readOnlyFacet);
  const ranges: Range<Decoration>[] = [];
  for (const block of blocks) {
    const active = !readOnly && state.selection.ranges.some((range) => range.from <= block.to && range.to >= block.from);
    if (active) continue;
    ranges.push(Decoration.replace({ widget: new HtmlBlockWidget(block.html), block: true }).range(block.from, block.to));
  }
  return Decoration.set(ranges, true);
}

const htmlBlocksField = StateField.define<{ blocks: HtmlBlock[]; decorations: DecorationSet }>({
  create(state) {
    const blocks = findBlocks(state);
    return { blocks, decorations: decorations(state, blocks) };
  },
  update(value, tr) {
    const reparsed = tr.effects.some((effect) => effect.is(treeGrowthEffect));
    const readOnlyChanged = tr.startState.facet(readOnlyFacet) !== tr.state.facet(readOnlyFacet);
    if (!tr.docChanged && !reparsed && !tr.selection && !readOnlyChanged) return value;
    const blocks = tr.docChanged || reparsed ? findBlocks(tr.state) : value.blocks;
    return { blocks, decorations: decorations(tr.state, blocks) };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

export function htmlBlocks(): Extension {
  return [htmlBlocksField, treeProgressPlugin];
}
