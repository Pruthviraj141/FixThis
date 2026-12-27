import { z } from 'zod';
import { redactSecrets, sanitizeText, sanitizeUrl } from './redaction';

export const CLOUD_LIMITS = {
  reportsPerWorkspace: 10, reportsGlobal: 1000, workspaces: 1000,
  retentionHours: 24, inactivityDays: 90, markdownBytes: 24 * 1024,
  screenshotBytes: 192 * 1024, bodyBytes: 320 * 1024, title: 120, pageUrl: 2048,
};
export const DAY = 86_400_000;
export const managementToken = z.string().regex(/^fxt_w_[A-Za-z0-9_-]{43}$/);
export const readToken = z.string().regex(/^fxt_r_[A-Za-z0-9_-]{43}$/);
export const uploadReport = z.strictObject({
  schemaVersion: z.literal(1), id: z.uuid(), title: z.string().trim().min(1).max(CLOUD_LIMITS.title),
  pageUrl: z.url({ protocol: /^https?$/ }).max(CLOUD_LIMITS.pageUrl).optional(),
  capturedAt: z.number().int().nonnegative().max(8.64e15),
  reportMarkdown: z.string().min(1).max(CLOUD_LIMITS.markdownBytes),
  screenshot: z.strictObject({
    mimeType: z.enum(['image/png', 'image/jpeg']),
    base64: z.string().min(4).max(Math.ceil(CLOUD_LIMITS.screenshotBytes / 3) * 4)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/).refine((value) => value.length % 4 === 0),
  }).optional(),
});
export type UploadReport = z.infer<typeof uploadReport>;
export const screenshotType = uploadReport.shape.screenshot.unwrap().shape.mimeType;
export const byteLength = (value: string) => new TextEncoder().encode(value).byteLength;

export function normalizeUpload(report: UploadReport): UploadReport {
  return {
    schemaVersion: 1, id: report.id,
    title: sanitizeText(report.title, CLOUD_LIMITS.title) || 'FixThis report',
    pageUrl: report.pageUrl ? sanitizeUrl(report.pageUrl) || undefined : undefined,
    capturedAt: report.capturedAt,
    reportMarkdown: redactSecrets(report.reportMarkdown.replace(/\r\n?/g, '\n'))
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').trim(),
    screenshot: report.screenshot,
  };
}

export const receiptSchema = z.object({
  id: z.uuid(), createdAt: z.number().int(), expiresAt: z.number().int(), hasScreenshot: z.boolean(),
});
export const metadataSchema = receiptSchema.extend({
  title: z.string(), pageUrl: z.string().nullable(), capturedAt: z.number().int(), schemaVersion: z.literal(1),
});
export const reportDetailSchema = metadataSchema.extend({ reportMarkdown: z.string() });
export const pairingSchema = z.object({
  workspaceId: z.uuid(), managementToken, readToken, mcpUrl: z.string().url(), reportRetentionHours: z.literal(24),
});
export const workspaceSchema = z.object({
  workspaceId: z.uuid(), createdAt: z.number().int(), lastActiveAt: z.number().int(),
  reportCount: z.number().int(), limits: z.object({
    reportsPerWorkspace: z.number(), reportsGlobal: z.number(), workspaces: z.number(), retentionHours: z.number(),
    inactivityDays: z.number(), markdownBytes: z.number(), screenshotBytes: z.number(), bodyBytes: z.number(),
    title: z.number(), pageUrl: z.number(),
  }),
});
export const cloudErrorSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
export type Receipt = z.infer<typeof receiptSchema>;
export type Metadata = z.infer<typeof metadataSchema>;
