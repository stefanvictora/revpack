import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import gifenc from 'gifenc';
import stringWidth from 'string-width';
import { stripVTControlCharacters } from 'node:util';

const cell = 11;
const lineHeight = 27;
const padding = 29;
const top = 85;
const background = '#0d1421';
const title = '#172234';
const divider = '#324055';
const foreground = '#d6e0ee';
const strong = '#f1f6fc';
const muted = '#9facbf';
const prompt = '#63e6bd';
const colors = { 31: '#ff8b89', 34: '#95bfff', 36: '#77d7ed' };

// Use one palette for the whole recording, including the antialiased edges of the text.
function terminalPalette() {
  const palette = [];
  function ramp(from, to) {
    const start = Buffer.from(from.slice(1), 'hex');
    const end = Buffer.from(to.slice(1), 'hex');
    for (let step = 0; step < 28; step++) {
      palette.push(Array.from(start, (value, i) => Math.round(value + ((end[i] - value) * step) / 27)));
    }
  }
  for (const color of [foreground, strong, muted, divider, ...Object.values(colors)]) ramp(background, color);
  ramp(title, prompt);
  ramp(title, strong);
  return palette;
}

function drawLine(ctx, line, y, font, separator) {
  let bold = false;
  let dim = false;
  let inverse = false;
  let color;
  let column = 0;
  // Only interpret the SGR styles used by the demo. Fail if a new style needs rendering.
  for (const part of line.split(/(\x1b\[[\d;]*m|🤖|│)/u)) {
    if (!part) continue;
    if (part.startsWith('\x1b')) {
      for (const code of part.slice(2, -1).split(';').map(Number)) {
        if (code === 0 || code === 22) bold = dim = false;
        if (code === 0 || code === 27) inverse = false;
        if (code === 0 || code === 39) color = undefined;
        if (code === 1) bold = true;
        else if (code === 2) dim = true;
        else if (code === 7) inverse = true;
        else if (code in colors) color = colors[code];
        else if (![0, 22, 27, 39].includes(code)) throw new Error(`Unsupported SGR code ${code}`);
      }
      continue;
    }
    const x = padding + column * cell;
    const width = stringWidth(part);
    if (part === '│' && column === separator) {
      ctx.fillStyle = divider;
      ctx.fillRect(x + 5, y, 2, lineHeight);
    } else {
      if (inverse) {
        ctx.fillStyle = foreground;
        ctx.fillRect(x, y, width * cell, lineHeight);
      }
      ctx.fillStyle = inverse ? background : (color ?? (dim ? muted : bold ? strong : foreground));
      ctx.font =
        part === '🤖'
          ? '17px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji"'
          : `${bold ? 'bold ' : ''}${font}`;
      ctx.fillText(part, x, y + 19, width * cell);
    }
    column += width;
  }
}

export function renderGif(frames, columns, rows) {
  const family = ['Consolas', 'Menlo', 'DejaVu Sans Mono', 'Liberation Mono'].find((name) => GlobalFonts.has(name));
  if (!family) throw new Error('Install a supported monospace font. See scripts/guided-publish-demo/README.md.');
  const font = `20px "${family}"`;
  const width = columns * cell + 2 * padding;
  const height = top + rows * lineHeight + 23;
  const ctx = createCanvas(width, height).getContext('2d');
  const palette = terminalPalette();
  const gif = gifenc.GIFEncoder();
  let previous;
  for (const { text, delay } of frames) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = title;
    ctx.fillRect(0, 0, width, 65);
    ctx.fillStyle = divider;
    ctx.fillRect(0, 65, width, 1);
    ctx.font = `bold ${font}`;
    ctx.fillStyle = prompt;
    ctx.fillText('>_', padding, 39);
    ctx.fillStyle = strong;
    ctx.fillText('revpack publish', padding + 37, 39);
    const lines = text.split('\n');
    const separator = stripVTControlCharacters(lines[0]).indexOf('│');
    lines.forEach((line, row) => drawLine(ctx, line, top + row * lineHeight, font, separator));

    // Keep the previous frame on screen and encode unchanged pixels as transparent.
    const rgba = ctx.getImageData(0, 0, width, height).data;
    const pixels = gifenc.applyPalette(rgba, palette);
    const delta = pixels.slice();
    if (previous) {
      for (let i = 0; i < pixels.length; i++) {
        if (pixels[i] === previous[i]) delta[i] = 255;
      }
    }
    gif.writeFrame(delta, width, height, {
      palette: previous ? undefined : palette,
      delay,
      dispose: 1,
      transparent: true,
      transparentIndex: 255,
    });
    previous = pixels;
  }
  gif.finish();
  return gif.bytes();
}
