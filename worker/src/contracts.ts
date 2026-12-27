import { byteLength, CLOUD_LIMITS, normalizeUpload, uploadReport, type UploadReport } from '../../utils/cloud-contract';

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfter?: number) {
    super(message);
  }
}

export const unavailable = () => new ApiError(404, 'NOT_FOUND', 'This report or route is unavailable.');
export const invalid = (message: string) => new ApiError(400, 'VALIDATION_ERROR', message);
export const tooLarge = (message = 'The report exceeds the upload limit.') => new ApiError(413, 'TOO_LARGE', message);
export const noStore = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

export function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: noStore });
}

export function failure(error: unknown) {
  const known = error instanceof ApiError ? error : new ApiError(500, 'INTERNAL_ERROR', 'FixThis could not complete the request.');
  const response = json({ error: { code: known.code, message: known.message } }, known.status);
  if (known.status === 401) response.headers.set('WWW-Authenticate', 'Bearer');
  if (known.retryAfter) response.headers.set('Retry-After', String(known.retryAfter));
  return response;
}

export async function limitedBody(request: Request, max: number, optional = false) {
  if (Number(request.headers.get('Content-Length')) > max) throw tooLarge();
  const reader = request.body?.getReader();
  if (!reader) {
    if (optional) return undefined;
    throw invalid('Send a JSON body.');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > max) throw tooLarge();
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    if (!text && optional) return undefined;
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw invalid('Send valid UTF-8 JSON.');
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function imageBytes(screenshot: NonNullable<UploadReport['screenshot']>) {
  const { base64, mimeType } = screenshot;
  if (base64.length > Math.ceil(CLOUD_LIMITS.screenshotBytes / 3) * 4) throw tooLarge('The screenshot exceeds 192 KiB.');
  let data: Uint8Array<ArrayBuffer>;
  try {
    data = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  } catch {
    throw invalid('Use a valid base64 PNG or JPEG screenshot.');
  }
  if (data.byteLength > CLOUD_LIMITS.screenshotBytes) throw tooLarge('The screenshot exceeds 192 KiB.');
  const pngHeader = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];
  const pngEnd = [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];
  const valid = mimeType === 'image/png'
    ? data.length >= 45 && pngHeader.every((byte, i) => data[i] === byte) &&
      pngEnd.every((byte, i) => data[data.length - pngEnd.length + i] === byte)
    : data.length >= 4 && data[0] === 255 && data[1] === 216 && data[2] === 255 &&
      data.at(-2) === 255 && data.at(-1) === 217;
  if (!valid) throw invalid('The screenshot does not match its declared PNG or JPEG format.');
  return data;
}

export async function readUpload(request: Request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) {
    throw invalid('Use Content-Type application/json.');
  }
  const raw = await limitedBody(request, CLOUD_LIMITS.bodyBytes);
  if (raw && typeof raw === 'object') {
    const item = raw as Partial<UploadReport>;
    if (typeof item.reportMarkdown === 'string' && byteLength(item.reportMarkdown) > CLOUD_LIMITS.markdownBytes) {
      throw tooLarge('The Markdown exceeds 24 KiB.');
    }
    if (typeof item.screenshot?.base64 === 'string' && item.screenshot.base64.length > CLOUD_LIMITS.screenshotBytes / 3 * 4) {
      throw tooLarge('The screenshot exceeds 192 KiB.');
    }
  }
  const parsed = uploadReport.safeParse(raw);
  if (!parsed.success) throw invalid('Check the report ID, title, timestamp, Markdown and optional screenshot.');
  if (parsed.data.screenshot) imageBytes(parsed.data.screenshot);
  const report = normalizeUpload(parsed.data);
  if (!report.reportMarkdown) throw invalid('The report is empty after redaction.');
  if (byteLength(report.reportMarkdown) > CLOUD_LIMITS.markdownBytes) throw tooLarge('The sanitised Markdown exceeds 24 KiB.');
  return report;
}
