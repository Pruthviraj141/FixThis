import { screenshotSchema, type Geometry, type Rect } from './schema';

export function cropPixels(element: Rect, viewport: Rect, imageWidth: number, imageHeight: number): Rect | null {
  const scaleX = imageWidth / viewport.width;
  const scaleY = imageHeight / viewport.height;
  const left = Math.max(0, Math.floor((element.x - viewport.x) * scaleX));
  const top = Math.max(0, Math.floor((element.y - viewport.y) * scaleY));
  const right = Math.min(imageWidth, Math.ceil((element.x + element.width - viewport.x) * scaleX));
  const bottom = Math.min(imageHeight, Math.ceil((element.y + element.height - viewport.y) * scaleY));
  return right > left && bottom > top && element.width > 0 && element.height > 0
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : null;
}

export async function cropScreenshot(data: string, geometry: Geometry) {
  const { element, viewport, masks } = geometry;
  const bytes = Uint8Array.from(atob(data.slice(data.indexOf(',') + 1)), (char) => char.charCodeAt(0));
  const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  try {
    const crop = cropPixels(element, viewport, image.width, image.height);
    if (!crop) throw new Error('Scroll the selected element into view and try again.');

    for (const maxEdge of [1600, 1024, 640, 320]) {
      const scale = Math.min(1, maxEdge / Math.max(crop.width, crop.height));
      const width = Math.max(1, Math.round(crop.width * scale));
      const height = Math.max(1, Math.round(crop.height * scale));
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext('2d');
      if (!context) break;
      context.drawImage(image, crop.x, crop.y, crop.width, crop.height, 0, 0, width, height);
      context.fillStyle = '#212121';
      for (const mask of masks) {
        const pixels = cropPixels(mask, viewport, image.width, image.height);
        if (!pixels) continue;
        // Extend the mask past the resampling edge to cover filtered pixels.
        const x = Math.floor((pixels.x - crop.x) * width / crop.width) - 2;
        const y = Math.floor((pixels.y - crop.y) * height / crop.height) - 2;
        context.fillRect(x, y, Math.ceil(pixels.width * width / crop.width) + 5,
          Math.ceil(pixels.height * height / crop.height) + 5);
      }
      for (const type of ['image/png', 'image/jpeg']) {
        const blob = await canvas.convertToBlob({ type, quality: 0.85 });
        if (blob.size > 630_000) continue;
        const buffer = new Uint8Array(await blob.arrayBuffer());
        let binary = '';
        for (let i = 0; i < buffer.length; i += 8192) {
          binary += String.fromCharCode(...buffer.subarray(i, i + 8192));
        }
        return screenshotSchema.parse({ url: `data:${blob.type};base64,${btoa(binary)}`, width, height });
      }
    }
    throw new Error('The screenshot could not be compressed within the size limit.');
  } finally {
    image.close();
  }
}
