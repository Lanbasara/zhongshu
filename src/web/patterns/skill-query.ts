/** Only the slash and the query to the left of the caret belong to the picker.
 * Letters on its right can be an existing draft, including an unbroken Chinese sentence. */
export function slashAt(text: string, cursor: number) {
  const match = /(?:^|\s)\/([\p{L}\p{N}_.:-]*)$/u.exec(text.slice(0, cursor));
  if (!match || /^[\p{L}\p{N}_.:-]*\//u.test(text.slice(cursor))) return null;
  const query = match[1] ?? '';
  return { start: cursor - query.length - 1, end: cursor, query: query.toLowerCase() };
}

export function replaceQuery(value: string, range: NonNullable<ReturnType<typeof slashAt>>, label: string) {
  const after = value.slice(range.end);
  const space = /^\s/u.test(after) ? '' : ' ';
  const text = value.slice(0, range.start) + label + space + after;
  const end = range.start + label.length;
  return { text, end, caret: end + (space || after.startsWith(' ') ? 1 : 0) };
}
