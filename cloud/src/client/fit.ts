// The largest box of a picture's shape (`width` : `height`) that fits in `availW` x `availH` (it may be bigger than the
// picture's own size: the small thumbnail is shown scaled up). Null when a size is missing or not positive.
export function fitBox(width: number | null, height: number | null, availW: number, availH: number): { w: number; h: number } | null {
  if (!width || !height || width <= 0 || height <= 0 || availW <= 0 || availH <= 0) return null;
  const scale = Math.min(availW / width, availH / height);
  return { w: Math.round(width * scale), h: Math.round(height * scale) };
}
