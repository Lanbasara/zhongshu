/** Both sides cap the raw response. Larger previews do not raise the JSON limit. */
export const previewLimits = {
  pdf: 32 * 1024 * 1024,
  xlsx: 8 * 1024 * 1024,
  xls: 8 * 1024 * 1024,
  csv: 8 * 1024 * 1024,
};
export type PreviewKind = keyof typeof previewLimits;
const kinds = Object.keys(previewLimits) as PreviewKind[];

export function previewKind(path: string) {
  const lower = path.toLowerCase();
  return kinds.find(kind => lower.endsWith('.' + kind));
}
