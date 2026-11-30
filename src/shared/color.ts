export interface AccentPalette {
  hex: string;
  hexBright: string;
  hexDeep: string;
  softBg: string;
  rimBorder: string;
  glow: string;
  heroGradient: string;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function srgbToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

export function contrastRatioRgb(
  a: [number, number, number],
  b: [number, number, number],
): number {
  const l1 = relativeLuminance(a[0], a[1], a[2]);
  const l2 = relativeLuminance(b[0], b[1], b[2]);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

const DARK_SURFACE: [number, number, number] = [17, 18, 20];

export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;

  if (max === min) {
    return [0, 0, l];
  }

  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  switch (max) {
    case rn:
      h = (gn - bn) / d + (gn < bn ? 6 : 0);
      break;
    case gn:
      h = (bn - rn) / d + 2;
      break;
    default:
      h = (rn - gn) / d + 4;
      break;
  }
  return [h / 6, s, l];
}

export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const hue2rgb = (p: number, q: number, t: number): number => {
    let tn = t;
    if (tn < 0) tn += 1;
    if (tn > 1) tn -= 1;
    if (tn < 1 / 6) return p + (q - p) * 6 * tn;
    if (tn < 1 / 2) return q;
    if (tn < 2 / 3) return p + (q - p) * (2 / 3 - tn) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, h) * 255),
    Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
  ];
}

function toHex(r: number, g: number, b: number): string {
  const part = (n: number) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, "0");
  return `#${part(r)}${part(g)}${part(b)}`.toUpperCase();
}

export function clampAccentHsl(h: number, s: number, l: number): AccentPalette {
  const hue = ((h % 1) + 1) % 1;
  // Keep saturation high and start at true mid-lightness so accents stay vivid instead of pastel,
  // nudging lightness upward only as needed to guarantee WCAG AA >= 5.0:1 against #111214.
  const sat = clamp(s, 0.82, 0.96);
  let light = clamp(l, 0.50, 0.58);
  let rgb = hslToRgb(hue, sat, light);
  while (contrastRatioRgb(rgb, DARK_SURFACE) < 5.0 && light < 0.72) {
    light = Math.min(0.72, light + 0.02);
    rgb = hslToRgb(hue, sat, light);
  }

  const [r, g, b] = rgb;
  const brightRgb = hslToRgb(hue, clamp(sat, 0.80, 0.98), clamp(light + 0.14, 0.66, 0.82));
  const deepRgb = hslToRgb(hue, clamp(sat, 0.84, 1.0), clamp(light - 0.10, 0.38, 0.52));

  return {
    hex: toHex(r, g, b),
    hexBright: toHex(brightRgb[0], brightRgb[1], brightRgb[2]),
    hexDeep: toHex(deepRgb[0], deepRgb[1], deepRgb[2]),
    softBg: `rgba(${r}, ${g}, ${b}, 0.18)`,
    rimBorder: `rgba(${r}, ${g}, ${b}, 0.55)`,
    glow: `rgba(${r}, ${g}, ${b}, 0.55)`,
    // Flat architectural glass sheet (ALIVE style): ~60-75% see-through with clean luminous light-wash reflection, zero bubble bevel.
    heroGradient: `linear-gradient(155deg, rgba(255, 255, 255, 0.56) 0%, rgba(${brightRgb[0]}, ${brightRgb[1]}, ${brightRgb[2]}, 0.34) 28%, rgba(255, 255, 255, 0.16) 54%, rgba(255, 255, 255, 0.48) 78%, rgba(255, 255, 255, 0.24) 100%)`,
  };
}

// Vivid warm amber-coral fallback when album art is missing or pure grayscale (e.g. ROXANNE).
export const DEFAULT_ACCENT: AccentPalette = clampAccentHsl(22 / 360, 0.94, 0.56);

export function paletteFromHex(hex: string | null | undefined): AccentPalette {
  if (!hex) return DEFAULT_ACCENT;
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return DEFAULT_ACCENT;
  const num = parseInt(m[1], 16);
  const r = (num >> 16) & 0xff;
  const g = (num >> 8) & 0xff;
  const b = num & 0xff;
  const [h, s, l] = rgbToHsl(r, g, b);
  if (s < 0.08) return DEFAULT_ACCENT;
  return clampAccentHsl(h, Math.max(s, 0.84), l);
}

export async function extractAccentColor(dataUrl: string | null): Promise<AccentPalette> {
  if (!dataUrl || typeof document === "undefined") {
    return DEFAULT_ACCENT;
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 24;
        canvas.height = 24;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(DEFAULT_ACCENT);
          return;
        }
        ctx.drawImage(img, 0, 0, 24, 24);
        const { data } = ctx.getImageData(0, 0, 24, 24);

        const bins = new Array<number>(24).fill(0);
        const binSat = new Array<number>(24).fill(0);
        const binLight = new Array<number>(24).fill(0);
        const binCount = new Array<number>(24).fill(0);

        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 128) continue;
          const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
          if (s < 0.28 || l < 0.10 || l > 0.90) continue;
          const bin = Math.min(23, Math.floor(h * 24));
          // Favor punchy saturated pixels over dull grays.
          const weight = s * s * (1 - Math.abs(l - 0.5));
          bins[bin] += weight;
          binSat[bin] += s;
          binLight[bin] += l;
          binCount[bin] += 1;
        }

        let bestBin = -1;
        let bestWeight = 0;
        for (let b = 0; b < 24; b++) {
          if (bins[b] > bestWeight) {
            bestWeight = bins[b];
            bestBin = b;
          }
        }

        if (bestBin < 0 || binCount[bestBin] < 4) {
          resolve(DEFAULT_ACCENT);
          return;
        }

        const avgS = binSat[bestBin] / binCount[bestBin];
        const avgL = binLight[bestBin] / binCount[bestBin];
        resolve(clampAccentHsl((bestBin + 0.5) / 24, Math.max(avgS, 0.84), avgL));
      } catch {
        resolve(DEFAULT_ACCENT);
      }
    };
    img.onerror = () => resolve(DEFAULT_ACCENT);
    img.src = dataUrl;
  });
}
