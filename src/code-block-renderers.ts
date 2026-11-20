// Fenced code blocks of given languages render as what they describe, e.g. ```mermaid as a
// diagram. Like the HTML blocks (html-blocks.ts): the block's lines are replaced by a widget
// while the selection is outside of them, clicking the widget puts the cursor into the block and
// shows the source. Only top-level blocks (not in lists or quotes).

import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { readOnlyFacet } from './read-only';
import { treeGrowthEffect, treeProgressPlugin } from './tree-progress';

/** Fills `container` with the rendering of `code`; a rejection shows its message instead. */
export type CodeBlockRenderer = (code: string, container: HTMLElement) => void | Promise<void>;

type CodeBlock = { from: number; to: number; language: string; code: string };

class RenderedCodeBlockWidget extends WidgetType {
  constructor(
    readonly block: CodeBlock,
    readonly render: CodeBlockRenderer,
  ) {
    super();
  }

  eq(other: RenderedCodeBlockWidget): boolean {
    return other.block.language === this.block.language && other.block.code === this.block.code;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-atomic-rendered-code';
    wrap.dataset.language = this.block.language;
    Promise.resolve()
      .then(() => this.render(this.block.code, wrap))
      .catch((error: unknown) => {
        wrap.replaceChildren();
        wrap.classList.add('cm-atomic-rendered-code-error');
        wrap.textContent = error instanceof Error ? error.message : String(error);
      })
      // The widget's height changed.
      .finally(() => view.requestMeasure());
    wrap.addEventListener('mousedown', (event) => {
      if (event.button !== 0 || view.state.facet(readOnlyFacet)) return;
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

function findBlocks(state: EditorState, renderers: Record<string, CodeBlockRenderer>): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    if (node.name !== 'FencedCode') continue;
    const info = node.node.getChild('CodeInfo');
    const language = info ? state.doc.sliceString(info.from, info.to).trim().toLowerCase() : '';
    if (!Object.prototype.hasOwnProperty.call(renderers, language)) continue;
    const text = node.node.getChild('CodeText');
    const from = state.doc.lineAt(node.from).from;
    const to = state.doc.lineAt(Math.max(node.from, node.to - 1)).to;
    blocks.push({ from, to, language, code: text ? state.doc.sliceString(text.from, text.to) : '' });
  }
  return blocks;
}

function decorations(state: EditorState, blocks: CodeBlock[], renderers: Record<string, CodeBlockRenderer>): DecorationSet {
  const readOnly = state.facet(readOnlyFacet);
  const ranges: Range<Decoration>[] = [];
  for (const block of blocks) {
    const active = !readOnly && state.selection.ranges.some((range) => range.from <= block.to && range.to >= block.from);
    if (active) continue;
    const widget = new RenderedCodeBlockWidget(block, renderers[block.language]);
    ranges.push(Decoration.replace({ widget, block: true }).range(block.from, block.to));
  }
  return Decoration.set(ranges, true);
}

/** Renders fenced code blocks by language (lowercase), e.g. `{ mermaid: renderDiagram }`. */
export function codeBlockRenderers(renderers: Record<string, CodeBlockRenderer>): Extension {
  const field = StateField.define<{ blocks: CodeBlock[]; decorations: DecorationSet }>({
    create(state) {
      const blocks = findBlocks(state, renderers);
      return { blocks, decorations: decorations(state, blocks, renderers) };
    },
    update(value, tr) {
      const reparsed = tr.effects.some((effect) => effect.is(treeGrowthEffect));
      const readOnlyChanged = tr.startState.facet(readOnlyFacet) !== tr.state.facet(readOnlyFacet);
      if (!tr.docChanged && !reparsed && !tr.selection && !readOnlyChanged) return value;
      const blocks = tr.docChanged || reparsed ? findBlocks(tr.state, renderers) : value.blocks;
      return { blocks, decorations: decorations(tr.state, blocks, renderers) };
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
  });
  return [field, treeProgressPlugin];
}
