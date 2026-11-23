// Obsidian callouts: a blockquote whose first line starts with `[!type]` (`+`/`-` after it for
// foldable ones), then the title. Shown as a box in the type's color, the marker as the type's
// icon, without a title the type's name. Line by line like the rest of the inline preview: the
// marker shows as source while its line is active. Foldable callouts are always open.

import type { SyntaxNode } from '@lezer/common';
import { tags } from '@lezer/highlight';
import type { MarkdownConfig } from '@lezer/markdown';
import type { Range, Text } from '@codemirror/state';
import { Decoration, WidgetType } from '@codemirror/view';

const MARKER = /^\[!([\w-]+)\][+-]?(?=\s|$)/;

/**
 * `[!type]` at the start of a paragraph as `CalloutMark`. Without it, it's parsed as a link.
 * The parser doesn't know the paragraph is in a blockquote; elsewhere, the marker stays text.
 */
export const calloutSyntax: MarkdownConfig = {
  defineNodes: [{ name: 'CalloutMark', style: tags.processingInstruction }],
  parseInline: [
    {
      name: 'CalloutMark',
      before: 'Link',
      parse(cx, next, pos) {
        if (next !== 91 /* [ */ || pos !== cx.offset) return -1;
        const match = MARKER.exec(cx.slice(pos, cx.end));
        return match ? cx.addElement(cx.elt('CalloutMark', pos, pos + match[0].length)) : -1;
      },
    },
  ],
};

// Lucide icons (ISC license, https://lucide.dev), like Obsidian's.
const ICONS = {
  pencil:
    '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
  clipboardList:
    '<rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  circleCheck: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  flame:
    '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  circleHelp: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  triangleAlert:
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
  bug: '<path d="m8 2 1.88 1.88"/><path d="M14.12 3.88 16 2"/><path d="M9 7.13v-1a3.003 3.003 0 1 1 6 0v1"/><path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6"/><path d="M12 20v-9"/><path d="M6.53 9C4.6 8.8 3 7.1 3 5"/><path d="M6 13H2"/><path d="M3 21c0-2.1 1.7-3.9 3.8-4"/><path d="M20.97 5c0 2.1-1.6 3.8-3.5 4"/><path d="M22 13h-4"/><path d="M17.2 17c2.1.1 3.8 1.9 3.8 4"/>',
  list: '<path d="M3 12h.01"/><path d="M3 18h.01"/><path d="M3 6h.01"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M8 6h13"/>',
  quote:
    '<path d="M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/><path d="M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/>',
};

// Obsidian's colors (RGB) and icons per type and its aliases; unknown types look like `note`.
type CalloutStyle = { color: string; icon: string };
const BLUE = '8, 109, 221';
const CYAN = '0, 191, 188';
const GREEN = '8, 185, 78';
const ORANGE = '236, 117, 0';
const RED = '233, 49, 71';
const PURPLE = '120, 82, 238';
const GRAY = '158, 158, 158';
const NOTE: CalloutStyle = { color: BLUE, icon: ICONS.pencil };
const STYLES: Record<string, CalloutStyle> = {};
const define = (types: string[], style: CalloutStyle) => types.forEach((type) => (STYLES[type] = style));
define(['note'], NOTE);
define(['abstract', 'summary', 'tldr'], { color: CYAN, icon: ICONS.clipboardList });
define(['info'], { color: BLUE, icon: ICONS.info });
define(['todo'], { color: BLUE, icon: ICONS.circleCheck });
define(['tip', 'hint', 'important'], { color: CYAN, icon: ICONS.flame });
define(['success', 'check', 'done'], { color: GREEN, icon: ICONS.check });
define(['question', 'help', 'faq'], { color: ORANGE, icon: ICONS.circleHelp });
define(['warning', 'caution', 'attention'], { color: ORANGE, icon: ICONS.triangleAlert });
define(['failure', 'fail', 'missing'], { color: RED, icon: ICONS.x });
define(['danger', 'error'], { color: RED, icon: ICONS.zap });
define(['bug'], { color: RED, icon: ICONS.bug });
define(['example'], { color: PURPLE, icon: ICONS.list });
define(['quote', 'cite'], { color: GRAY, icon: ICONS.quote });

class CalloutIconWidget extends WidgetType {
  constructor(
    readonly icon: string,
    readonly title: string,
  ) {
    super();
  }

  eq(other: CalloutIconWidget): boolean {
    return other.icon === this.icon && other.title === this.title;
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-atomic-callout-icon';
    span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${this.icon}</svg>`;
    if (this.title) span.append(this.title);
    return span;
  }
}

/** For a callout's Blockquote node: its lines as the box, the marker as icon unless its line is active. */
export function decorateCallout(
  quote: SyntaxNode,
  doc: Text,
  activeLines: Set<number>,
  ranges: Range<Decoration>[],
): void {
  // The marker starts the quote's first line: its first QuoteMark, then the paragraph.
  const paragraph = quote.firstChild?.nextSibling;
  const mark = paragraph?.name === 'Paragraph' ? paragraph.firstChild : null;
  if (mark?.name !== 'CalloutMark') return;

  const type = MARKER.exec(doc.sliceString(mark.from, mark.to))![1].toLowerCase();
  const style = STYLES[type] ?? NOTE;
  const firstLine = doc.lineAt(quote.from);
  const lastLine = doc.lineAt(quote.to);
  for (let n = firstLine.number; n <= lastLine.number; n++) {
    const classes = ['cm-atomic-callout'];
    if (n === firstLine.number) classes.push('cm-atomic-callout-title');
    if (n === lastLine.number) classes.push('cm-atomic-callout-last');
    ranges.push(
      Decoration.line({
        class: classes.join(' '),
        attributes: { style: `--atomic-callout-color: ${style.color}` },
      }).range(doc.line(n).from),
    );
  }

  if (activeLines.has(firstLine.number)) return;
  let to = mark.to;
  while (to < firstLine.to && /[ \t]/.test(doc.sliceString(to, to + 1))) to++;
  // Without a title, the type's name, like in Obsidian.
  const title = to === firstLine.to ? type.charAt(0).toUpperCase() + type.slice(1) : '';
  ranges.push(Decoration.replace({ widget: new CalloutIconWidget(style.icon, title) }).range(mark.from, to));
}
