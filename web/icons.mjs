const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_PATHS = {
  'chevron-left': ['m15 18-6-6 6-6'],
  'chevron-right': ['m9 18 6-6-6-6'],
  play: ['polygon:6 3 20 12 6 21 6 3'],
  pause: ['rect:6 4 4 16 1', 'rect:14 4 4 16 1'],
  repeat: ['m17 2 4 4-4 4', 'M3 11v-1a4 4 0 0 1 4-4h14', 'm7 22-4-4 4-4', 'M21 13v1a4 4 0 0 1-4 4H3'],
  volume: ['polygon:11 5 6 9 2 9 2 15 6 15 11 19 11 5', 'M15.54 8.46a5 5 0 0 1 0 7.07', 'M19.07 4.93a10 10 0 0 1 0 14.14'],
  'volume-x': ['polygon:11 5 6 9 2 9 2 15 6 15 11 19 11 5', 'm22 9-6 6', 'm16 9 6 6'],
  upload: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm17 8-5-5-5 5', 'M12 3v12'],
  download: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm7 10 5 5 5-5', 'M12 15V3'],
  film: ['rect:2 4 20 16 2', 'M7 4v16', 'M17 4v16', 'M2 12h20', 'M2 8h5', 'M2 16h5', 'M17 8h5', 'M17 16h5'],
  smartphone: ['rect:5 2 14 20 2', 'M12 18h.01'],
  grid: ['rect:3 3 18 18 2', 'M3 9h18', 'M3 15h18', 'M9 3v18', 'M15 3v18'],
  image: ['rect:3 3 18 18 2', 'circle:9 9 2', 'm21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21'],
  'rotate-ccw': ['M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8', 'M3 3v5h5'],
  type: ['M4 7V4h16v3', 'M9 20h6', 'M12 4v16'],
  clapperboard: ['M20.2 6 3 11l-.9-2.4c-.3-1.1.3-2.2 1.3-2.5l13.5-4c1.1-.3 2.2.3 2.5 1.3Z', 'm6.2 5.3 3.1 3.9', 'm12.4 3.4 3.1 4', 'M3 11h18v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z'],
  plus: ['M5 12h14', 'M12 5v14'],
  x: ['M18 6 6 18', 'm6 6 12 12'],
  trash: ['M3 6h18', 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6', 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2'],
  folder: ['M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z']
};

export function createIcon(name, className = 'icon') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', className);
  for (const spec of ICON_PATHS[name] || []) {
    if (spec.startsWith('rect:')) {
      const [x, y, width, height, rx] = spec.slice(5).split(' ');
      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', x);
      rect.setAttribute('y', y);
      rect.setAttribute('width', width);
      rect.setAttribute('height', height);
      if (rx) rect.setAttribute('rx', rx);
      svg.append(rect);
    } else if (spec.startsWith('circle:')) {
      const [cx, cy, r] = spec.slice(7).split(' ');
      const circle = document.createElementNS(SVG_NS, 'circle');
      circle.setAttribute('cx', cx);
      circle.setAttribute('cy', cy);
      circle.setAttribute('r', r);
      svg.append(circle);
    } else if (spec.startsWith('polygon:')) {
      const poly = document.createElementNS(SVG_NS, 'polygon');
      poly.setAttribute('points', spec.slice(8));
      svg.append(poly);
    } else {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', spec);
      svg.append(path);
    }
  }
  return svg;
}
