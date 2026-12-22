// PDF.js's parser thread (PDF structure, fonts, image decoding), with two
// adjustments carried over from PDFThing.
import 'pdfjs-dist/build/pdf.worker.min.mjs';

// The parser assembles decoded images on scratch canvases and finds the
// largest canvas it may use by reading a pixel back from one. Left to the
// browser those canvases live on the GPU although the pages are painted in
// memory, so every image is uploaded only to be read back. Kept in memory
// they cost nothing extra, and the GPU is left to the board.
type GetContext = (this: OffscreenCanvas, type: string, options?: object) => unknown;
const getContext = OffscreenCanvas.prototype.getContext as GetContext;
OffscreenCanvas.prototype.getContext = function (this: OffscreenCanvas, type: string, options) {
  return getContext.call(
    this,
    type,
    type === '2d' ? { ...options, willReadFrequently: true } : options,
  );
} as GetContext as typeof OffscreenCanvas.prototype.getContext;

// A document closed while it is still loading makes the parser abandon the
// load by throwing inside a promise nothing awaits. That is its ordinary way
// out, not an error to report.
addEventListener('unhandledrejection', (event) => {
  if ((event.reason as Error | undefined)?.message?.startsWith('Worker was terminated'))
    event.preventDefault();
});
