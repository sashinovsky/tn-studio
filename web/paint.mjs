export const validColor = color => Array.isArray(color) && color.length === 3
  && color.every(channel => Number.isFinite(channel) && channel >= 0 && channel <= 1);

export function validPaint(paint) {
  return validColor(paint) || (Number.isFinite(paint?.angle) && paint.angle >= 0 && paint.angle <= 360
    && Array.isArray(paint.stops) && paint.stops.length >= 2 && paint.stops.length <= 32
    && paint.stops.every(stop => Number.isFinite(stop?.offset) && stop.offset >= 0 && stop.offset <= 1
      && validColor(stop.color)));
}

export function paintStyle(ctx, paint, alpha, x, y, width, height) {
  const rgb = color => `rgba(${color.slice(0, 3).map(channel => Math.round(channel * 255)).join(',')},${alpha})`;
  if (Array.isArray(paint) || !width || !height) return rgb(Array.isArray(paint) ? paint : paint.stops[0].color);
  const angle = paint.angle * Math.PI / 180;
  const dx = Math.cos(angle), dy = Math.sin(angle);
  const span = (Math.abs(width * dx) + Math.abs(height * dy)) / 2;
  const cx = x + width / 2, cy = y + height / 2;
  const gradient = ctx.createLinearGradient(cx - dx * span, cy - dy * span, cx + dx * span, cy + dy * span);
  for (const stop of [...paint.stops].sort((a, b) => a.offset - b.offset)) {
    gradient.addColorStop(stop.offset, rgb(stop.color));
  }
  return gradient;
}
