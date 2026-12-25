import type { EmbeddedBrowserInspectHit } from "../types/embeddedBrowser";

export interface AnnotationRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The single trusted Main capture result. viewport is the logical guest size used by inspect. */
export interface BrowserGuestCapture {
  sessionId: string;
  generation: number;
  dataBase64: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
  viewport: { width: number; height: number };
}

export interface ClampedAnnotationRect {
  rect: AnnotationRect;
  clipped: boolean;
}

export interface AnnotationImageResult {
  data: string;
  mediaType: "image/png";
  width: number;
  height: number;
  rect: AnnotationRect;
  clipped: boolean;
}

/** Keep a selected element's rectangle inside the captured logical viewport. */
export function clampAnnotationRect(rect: AnnotationRect, viewport: { width: number; height: number }): ClampedAnnotationRect {
  const left = Math.max(0, Math.min(viewport.width, rect.x));
  const top = Math.max(0, Math.min(viewport.height, rect.y));
  const right = Math.max(left, Math.min(viewport.width, rect.x + rect.width));
  const bottom = Math.max(top, Math.min(viewport.height, rect.y + rect.height));
  return {
    rect: { x: left, y: top, width: right - left, height: bottom - top },
    clipped: left !== rect.x || top !== rect.y || right !== rect.x + rect.width || bottom !== rect.y + rect.height,
  };
}

/** Map logical guest viewport coordinates to the actual captured image pixels. */
export function mapAnnotationRect(
  rect: AnnotationRect,
  viewport: { width: number; height: number },
  image: { width: number; height: number },
): ClampedAnnotationRect {
  const clamped = clampAnnotationRect(rect, viewport);
  const sx = image.width / Math.max(1, viewport.width);
  const sy = image.height / Math.max(1, viewport.height);
  return {
    clipped: clamped.clipped,
    rect: {
      x: clamped.rect.x * sx,
      y: clamped.rect.y * sy,
      width: clamped.rect.width * sx,
      height: clamped.rect.height * sy,
    },
  };
}

function frameDataUrl(capture: Pick<BrowserGuestCapture, "dataBase64" | "mimeType">): string {
  return capture.dataBase64.startsWith("data:")
    ? capture.dataBase64
    : `data:${capture.mimeType};base64,${capture.dataBase64}`;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Browser screenshot could not be decoded"));
    image.src = src;
  });
}

/** Draw the selected element into the image pixels, with a white keyline and red inner stroke. */
export async function drawAnnotationFrame(
  capture: Pick<BrowserGuestCapture, "dataBase64" | "mimeType" | "width" | "height">,
  hit: AnnotationRect | Pick<EmbeddedBrowserInspectHit, "rect">,
  viewport: { width: number; height: number },
): Promise<AnnotationImageResult> {
  const width = Math.max(1, Math.round(capture.width));
  const height = Math.max(1, Math.round(capture.height));
  const hitRect = "rect" in hit ? hit.rect : hit;
  const mapped = mapAnnotationRect(hitRect, viewport, { width, height });
  if (mapped.rect.width <= 0 || mapped.rect.height <= 0) throw new Error("Selected element is outside the captured viewport");
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas is unavailable for browser annotation");
  const image = await loadImage(frameDataUrl(capture));
  if (image.naturalWidth !== width || image.naturalHeight !== height) {
    throw new Error("Browser screenshot dimensions do not match its image bytes");
  }
  context.drawImage(image, 0, 0, width, height);
  const lineWidth = Math.max(2, Math.min(8, Math.round(Math.max(width / Math.max(1, viewport.width), height / Math.max(1, viewport.height)) * 2.5)));
  context.save();
  context.lineJoin = "round";
  context.strokeStyle = "rgba(255,255,255,0.96)";
  context.lineWidth = lineWidth + 4;
  context.strokeRect(mapped.rect.x, mapped.rect.y, mapped.rect.width, mapped.rect.height);
  context.strokeStyle = "#ef4444";
  context.lineWidth = lineWidth;
  context.strokeRect(mapped.rect.x, mapped.rect.y, mapped.rect.width, mapped.rect.height);
  context.restore();
  return {
    data: canvas.toDataURL("image/png"),
    mediaType: "image/png",
    width,
    height,
    rect: mapped.rect,
    clipped: mapped.clipped,
  };
}

/** Capture once through Main's owner/generation checked bridge, then return only the framed image. */
export async function captureAnnotationImage(options: {
  sessionId: string;
  generation: number;
  hit: AnnotationRect | Pick<EmbeddedBrowserInspectHit, "rect">;
  expectedViewport?: { width: number; height: number };
  capture: (sessionId: string, generation: number) => Promise<BrowserGuestCapture>;
}): Promise<AnnotationImageResult> {
  const capture = await options.capture(options.sessionId, options.generation);
  if (capture.sessionId !== options.sessionId || capture.generation !== options.generation) {
    throw new Error("Browser page changed before screenshot capture");
  }
  if (!capture.viewport?.width || !capture.viewport?.height) throw new Error("Browser viewport size is unavailable");
  if (options.expectedViewport && (capture.viewport.width !== options.expectedViewport.width
    || capture.viewport.height !== options.expectedViewport.height)) {
    throw new Error("Browser viewport changed before screenshot capture; select the element again");
  }
  return drawAnnotationFrame(capture, options.hit, capture.viewport);
}
