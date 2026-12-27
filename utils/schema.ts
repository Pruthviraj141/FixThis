import { z } from 'zod';

export const rect = z.object({
  x: z.number(), y: z.number(), width: z.number().nonnegative(), height: z.number().nonnegative(),
});
const viewport = z.object({
  width: z.number().positive(), height: z.number().positive(), devicePixelRatio: z.number().positive(),
});
const styles = z.record(z.string().regex(/^[a-z-]+$/).max(50), z.string().max(240))
  .refine((value) => Object.keys(value).length <= 40);
const attributes = z.record(z.string().regex(/^[a-z][a-z0-9-]*$/).max(48), z.string().max(240))
  .refine((value) => Object.keys(value).length <= 24);

export const contextSchema = z.object({
  page: z.object({ url: z.httpUrl().max(2048), title: z.string().max(240), viewport }),
  element: z.object({
    tag: z.string().min(1).max(80),
    text: z.string().max(500),
    html: z.string().max(2200),
    selector: z.string().max(350).nullable(),
    attributes,
    styles,
    rect,
    parent: z.object({ tag: z.string().max(80), styles, rect }).nullable(),
    hints: z.object({ component: z.string().max(120).optional(), source: z.string().max(240).optional() }).optional(),
  }),
});

export const reportSchema = contextSchema.extend({
  version: z.literal(1),
  issue: z.object({
    description: z.string().trim().min(1).max(3000),
    expected: z.string().trim().max(1500),
    actual: z.string().trim().max(1500),
  }),
});

export const screenshotSchema = z.object({
  url: z.string().max(850_000).regex(/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/]+=*$/),
  width: z.number().int().positive().max(1600),
  height: z.number().int().positive().max(1600),
});
export const captureSchema = z.object({
  id: z.uuid(),
  documentId: z.string().min(1).max(80),
  savedAt: z.number(),
  context: contextSchema,
  screenshot: screenshotSchema.optional(),
});
const tabId = z.number().int().nonnegative();
const target = { tabId, windowId: tabId };
export const requestSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), ...target }),
  z.object({ type: z.literal('read'), ...target }),
  z.object({ type: z.literal('clear'), ...target }),
  z.object({ type: z.literal('screenshot'), ...target, id: z.uuid() }),
  z.object({ type: z.literal('selected'), id: z.uuid(), context: contextSchema }),
  z.object({ type: z.literal('picker-ended') }),
]);
export const contentRequestSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('pick') }),
  z.object({ type: z.literal('picking') }),
  z.object({ type: z.literal('cancel') }),
  z.object({ type: z.literal('geometry'), id: z.uuid() }),
]);
export const geometrySchema = z.object({
  element: rect,
  viewport: rect.extend({ width: z.number().positive(), height: z.number().positive() }),
  devicePixelRatio: z.number().positive(),
  scrollX: z.number(),
  scrollY: z.number(),
  masks: z.array(rect).max(300),
});
export const pickerStateSchema = z.object({ picking: z.boolean() });
export const responseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    capture: captureSchema.nullable().optional(),
    picking: z.boolean().optional(),
  }),
  z.object({ ok: z.literal(false), error: z.string().max(500) }),
]);

export type Rect = z.infer<typeof rect>;
export type Geometry = z.infer<typeof geometrySchema>;
export type Context = z.infer<typeof contextSchema>;
export type Capture = z.infer<typeof captureSchema>;
export type Screenshot = z.infer<typeof screenshotSchema>;
export type Report = z.infer<typeof reportSchema>;
export type Request = z.infer<typeof requestSchema>;
export type Response = z.infer<typeof responseSchema>;
