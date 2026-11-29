export interface AccentPalette {
  hex: string;
  softBg: string;
  glow: string;
  heroGradient: string;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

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
  // Enforce lightness >= 62% and saturation >= 55% so accents stay legible on #111214 (WCAG AA).
  const sat = clamp(s, 0.55, 0.85);
  const light = clamp(l, 0.62, 0.78);
  const [r, g, b] = hslToRgb(hue, sat, light);
  const hex = toHex(r, g, b);
  return {
    hex,
    softBg: `rgba(${r}, ${g}, ${b}, 0.14)`,
    glow: `rgba(${r}, ${g}, ${b}, 0.42)`,
    heroGradient: `linear-gradient(180deg, rgba(243, 241, 236, 0.48) 0%, rgba(${r}, ${g}, ${b}, 0.36) 100%)`,
  };
}

export const DEFAULT_ACCENT: AccentPalette = clampAccentHsl(39 / 360, 0.75, 0.64);

export async function extractAccentColor(dataUrl: string | null): Promise<AccentPalette> {
  if (!dataUrl || typeof document === "undefined") {
    return DEFAULT_ACCENT;
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 16;
        canvas.height = 16;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(DEFAULT_ACCENT);
          return;
        }
        ctx.drawImage(img, 0, 0, 16, 16);
        const { data } = ctx.getImageData(0, 0, 16, 16);

        const bins = new Array<number>(24).fill(0);
        const binSat = new Array<number>(24).fill(0);
        const binLight = new Array<number>(24).fill(0);
        const binCount = new Array<number>(24).fill(0);

        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 128) continue;
          const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
          if (s < 0.22 || l < 0.08 || l > 0.94) continue;
          const bin = Math.min(23, Math.floor(h * 24));
          const weight = s * (1 - Math.abs(l - 0.5));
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

        if (bestBin < 0 || binCount[bestBin] === 0) {
          resolve(DEFAULT_ACCENT);
          return;
        }

        const avgS = binSat[bestBin] / binCount[bestBin];
        const avgL = binLight[bestBin] / binCount[bestBin];
        resolve(clampAccentHsl((bestBin + 0.5) / 24, avgS, avgL));
      } catch {
        resolve(DEFAULT_ACCENT);
      }
    };
    img.onerror = () => resolve(DEFAULT_ACCENT);
    img.src = dataUrl;
  });
}
