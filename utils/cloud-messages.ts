import { z } from 'zod';
import { metadataSchema, readToken, receiptSchema, uploadReport, workspaceSchema } from './cloud-contract';

export const cloudRequest = z.discriminatedUnion('type', [
  z.object({ type: z.literal('cloud-status') }),
  z.object({ type: z.literal('cloud-pair') }),
  z.object({ type: z.literal('cloud-check') }),
  z.object({ type: z.literal('cloud-reveal') }),
  z.object({ type: z.literal('cloud-rotate'), confirmed: z.literal(true) }),
  z.object({ type: z.literal('cloud-delete-workspace'), confirmed: z.literal(true) }),
  z.object({ type: z.literal('cloud-disconnect'), confirmed: z.literal(true) }),
  z.object({ type: z.literal('cloud-delete-report'), id: z.uuid() }),
  z.object({ type: z.literal('cloud-upload'), report: uploadReport }),
]);
export type CloudRequest = z.infer<typeof cloudRequest>;
export const cloudResponse = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true), connected: z.boolean().optional(), mcpUrl: z.string().url().optional(),
    readToken: readToken.optional(), workspace: workspaceSchema.optional(),
    reports: z.array(metadataSchema).max(10).optional(), receipt: receiptSchema.optional(),
  }),
  z.object({ ok: z.literal(false), error: z.string().max(500), code: z.string() }),
]);
export type CloudResult = Omit<Extract<z.infer<typeof cloudResponse>, { ok: true }>, 'ok'>;
