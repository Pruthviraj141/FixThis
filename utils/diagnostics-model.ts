import { z } from 'zod';

export const LIMITS = {
  age: 60_000, events: 500, pending: 100, bytes: 512 * 1024, frames: 8,
  previewBytes: 16 * 1024, previewChars: 600, checkpoint: 900, report: 12_000,
};
export const diagnosticsKey = 'fixthis:diagnostics';
export const viewportSchema = z.object({
  width: z.number().positive(), height: z.number().positive(), devicePixelRatio: z.number().positive(),
});
const url = z.string().max(2048);
const label = z.string().max(240);
const count = z.number().int().nonnegative();
const sessionId = z.uuid();
const frame = z.object({
  url, line: count.optional(), column: count.optional(), name: label.optional(),
});
export const interactionSchema = z.object({
  action: z.enum(['click', 'submit']), label, identifiers: z.array(label).max(5),
});
const payload = z.discriminatedUnion('kind', [
  interactionSchema.extend({ kind: z.literal('interaction') }),
  z.object({ kind: z.literal('navigation'), url, spa: z.boolean() }),
  z.object({ kind: z.enum(['console', 'exception']), message: z.string().max(700), errorType: label.optional() }),
  z.object({
    kind: z.literal('network'), url, method: z.string().max(24), resource: label,
    initiator: label.optional(), startedAt: z.number(), status: count.optional(), mime: label.optional(),
    duration: count.optional(),
    state: z.enum(['pending', 'success', 'http-error', 'transport', 'cors', 'blocked', 'cancelled', 'redirect']),
    failure: label.optional(), previewable: z.boolean().optional(),
  }),
]);
export const eventSchema = z.object({
  version: z.literal(1), sessionId, tabId: count, seq: count, segment: count,
  timestamp: z.number(), lastTimestamp: z.number(), nativeTimestamp: z.number().optional(),
  severity: z.enum(['info', 'warning', 'error']), repeat: count,
  source: frame.optional(), stack: z.array(frame).max(LIMITS.frames).optional(), payload,
});
export const sessionSchema = z.object({
  version: z.literal(1), id: sessionId, tabId: count, origin: url, url, title: label,
  viewport: viewportSchema.optional(), segment: count, startedAt: z.number(), endedAt: z.number().optional(),
  status: z.enum(['attaching', 'recording', 'stopping', 'stopped', 'error', 'detached']),
  limitations: z.array(label).max(12), events: z.array(eventSchema).max(LIMITS.events), dropped: count,
});
export const diagnosticsSnapshotSchema = z.object({
  version: z.literal(1), sessionId, capturedAt: z.number(), anchor: z.number(), anchorSeq: count.optional(),
  events: z.array(eventSchema).max(LIMITS.events), selected: z.array(count).max(LIMITS.events),
  labels: z.record(z.string(), z.array(label).max(3)), total: count, dropped: count,
  limitations: z.array(label).max(12), excerpts: z.record(z.string(), z.string().max(LIMITS.previewChars)).optional(),
});
const target = { tabId: count, windowId: count };
export const diagnosticRequests = [
  z.object({ type: z.literal('diagnostics-read') }),
  z.object({ type: z.literal('diagnostics-start'), ...target }),
  z.object({ type: z.literal('diagnostics-stop'), id: sessionId }),
  z.object({ type: z.literal('diagnostics-clear'), id: sessionId }),
  z.object({ type: z.literal('diagnostics-snapshot'), ...target, id: sessionId }),
  z.object({ type: z.literal('diagnostics-preview'), ...target, id: sessionId, seq: count }),
  z.object({ type: z.literal('diagnostics-interaction'), id: sessionId, interaction: interactionSchema, viewport: viewportSchema }),
] as const;

export type DiagnosticEvent = z.infer<typeof eventSchema>;
export type Payload = DiagnosticEvent['payload'];
export type NetworkPayload = Extract<Payload, { kind: 'network' }>;
export type Source = z.infer<typeof frame>;
export type Session = z.infer<typeof sessionSchema>;
export type Snapshot = z.infer<typeof diagnosticsSnapshotSchema>;
export type DiagnosticRequest = z.infer<(typeof diagnosticRequests)[number]>;
export type Evidence = Pick<DiagnosticEvent, 'payload' | 'severity' | 'source' | 'stack' | 'nativeTimestamp'>;

export function identifiers(attributes: Record<string, string>) {
  return ['id', 'data-testid', 'data-test', 'data-cy', 'aria-label']
    .flatMap((key) => attributes[key] ? [`${key}=${attributes[key]}`.slice(0, 240)] : []);
}
