const tableBytes = 24 * 1024 * 1024;

/** Both sides cap the raw response. Larger previews do not raise the JSON limit. */
export const previewLimits = {
  pdf: 96 * 1024 * 1024,
  xlsx: tableBytes,
  xls: tableBytes,
  csv: tableBytes,
};
export type PreviewKind = keyof typeof previewLimits;
const kinds = Object.keys(previewLimits) as PreviewKind[];

export function previewKind(path: string) {
  const lower = path.toLowerCase();
  return kinds.find(kind => lower.endsWith('.' + kind));
}
