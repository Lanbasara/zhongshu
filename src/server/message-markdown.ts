import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import type { NativeItem } from '../harness/types.ts';

// Use the same Markdown constructs as the transcript. Literal underscores, code
// and link destinations are not interchangeable with displayed selections.
function markdown(text: string) {
  const tree = fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const images = new Set<string>();
  const definitions = new Map<string, string>();
  const references = new Set<string>();
  const parts: string[] = [];
  function visit(node: typeof tree | (typeof tree.children)[number]) {
    if (node.type === 'image') images.add(node.url);
    if (node.type === 'imageReference') references.add(node.identifier);
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if ('value' in node && node.type !== 'html') parts.push(node.value);
    if (node.type === 'break' || node.type === 'image') parts.push('\n');
    if ('children' in node) {
      for (const child of node.children) visit(child);
      if (['paragraph', 'heading', 'tableCell', 'listItem'].includes(node.type)) parts.push('\n');
    }
  }
  visit(tree);
  for (const id of references) {
    const url = definitions.get(id);
    if (url) images.add(url);
  }
  return { images, text: parts.join('') };
}

export function embeddedImage(item: NativeItem, source: string): boolean {
  if (item.kind !== 'assistant') return false;
  try { return markdown(item.text).images.has(source); } catch { return false; }
}

export function matchesQuote(item: NativeItem, text: string): boolean {
  if (!text.trim() || (item.kind !== 'assistant' && item.kind !== 'user')) return false;
  if (item.text.includes(text)) return true;
  if (item.kind !== 'assistant') return false;
  const normalize = (s: string) => s.replace(/\s+/gu, ' ');
  try { return normalize(markdown(item.text).text).includes(normalize(text)); } catch { return false; }
}
