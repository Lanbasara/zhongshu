import { z } from 'zod';
import { previewLimits } from '../shared/document-preview.ts';
import { parseSheets } from './sheet-data.ts';

z.config({ jitless: true });
const input = z.object({ format: z.enum(['csv', 'xls', 'xlsx']), bytes: z.instanceof(Uint8Array) }).strict()
  .refine(({ format, bytes }) => bytes.length <= previewLimits[format]);

self.onmessage = (event: MessageEvent<unknown>) => {
  const parsed = input.safeParse(event.data);
  if (!parsed.success) return self.postMessage({ error: 'invalid' });
  const { format, bytes } = parsed.data;
  self.postMessage(parseSheets(format, bytes));
};
