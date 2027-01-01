import { z } from 'zod';
import { messageText } from './content.ts';
import { realClock, realDate, validZone, zoned, zonedInstant } from '../sichen/time.ts';

export const lateWindow = 5 * 60_000;
export const timedLimit = 16;
export const timedCapacity = 256;
const time = z.int().min(0).max(253402300799999);
const zone = z.string().min(1).max(80).regex(/^[A-Za-z0-9_+./-]+$/).refine(validZone);
// No transformation. Validate the same text as ordinary input, but disallow commands and non-text input.
export const timedText = messageText.refine(value => !!value.trim() && !value.includes('\0') &&
  !/^\s*\/[\p{L}\p{N}_:-]+(?:\s|$)/u.test(value) && !/[\uD800-\uDFFF]/u.test(value));
export const timedDraft = z.object({ text: timedText, dueAt: time, timeZone: zone }).strict();
export type TimedDraft = z.infer<typeof timedDraft>;
const identity = { id: z.uuid(), version: z.int().positive() };
export const timedCommand = z.discriminatedUnion('action', [
  timedDraft.extend({ action: z.literal('confirm'), ...identity, version: z.int().nonnegative() }).strict(),
  z.object({ action: z.literal('cancel'), ...identity }).strict(),
]);
export type TimedCommand = z.infer<typeof timedCommand>;
export const missedReason = z.enum(['expired', 'waiting', 'stopped', 'target', 'archived', 'restored', 'rejected']);
export type MissedReason = z.infer<typeof missedReason>;
export const timedMessage = timedDraft.extend({ ...identity, conversationId: z.uuid(),
  state: z.enum(['proposal', 'pending', 'missed', 'sending', 'unknown', 'sent']),
  reason: missedReason.optional(), confirmedAt: time.optional(), sentAt: time.optional(),
}).strict();
export type TimedMessage = z.infer<typeof timedMessage>;
export const timedStamp = z.object({ confirmedAt: time, sentAt: time }).strict();
export const timedAgenda = z.object({ messages: z.array(timedMessage.extend({ text: z.string().max(240) })).max(timedCapacity) }).strict();

// Confirm an unambiguous wall time. Never normalize a skipped or repeated minute into a different appointment.
export function messageInstant(date: string, clock: string, timeZone: string): number | null {
  if (!realDate(date) || !realClock(clock) || !zone.safeParse(timeZone).success) return null;
  const at = zonedInstant(date, clock, timeZone);
  const matches = (ms: number) => {
    const local = zoned(ms, timeZone);
    return local.date === date && local.time === clock;
  };
  if (!matches(at)) return null;
  for (const hours of [-24, 24]) {
    const other = at + hours * 3600000;
    const local = zoned(other, timeZone);
    const offset = Date.parse(`${local.date}T${local.time}:00Z`) - other;
    const candidate = Date.parse(`${date}T${clock}:00Z`) - offset;
    if (candidate !== at && matches(candidate)) return null;
  }
  return at;
}
