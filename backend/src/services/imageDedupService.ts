import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { config } from '../config.js';

export interface ImageSignature {
  localRelativePath: string;
  phash: string;
  colorSig: string;
}

/**
 * 计算 32x32 灰度图像的 2D-DCT 64位感知哈希 (pHash, 16位十六进制字符串)
 */
function compute2dDctPhash(pixels32x32: Uint8Array): string {
  const N = 32;
  const K = 8;
  const dctVals: number[] = [];

  const cosTable: number[][] = Array.from({ length: K }, (_, u) =>
    Array.from({ length: N }, (__, x) => Math.cos(((2 * x + 1) * u * Math.PI) / (2 * N)))
  );

  for (let u = 0; u < K; u++) {
    for (let v = 0; v < K; v++) {
      let sum = 0;
      for (let x = 0; x < N; x++) {
        const cosUX = cosTable[u][x];
        const rowOffset = x * N;
        for (let y = 0; y < N; y++) {
          sum += pixels32x32[rowOffset + y] * cosUX * cosTable[v][y];
        }
      }
      dctVals.push(sum);
    }
  }

  // Exclude DC component [0] when computing median so brightness changes don't skew hash
  const acVals = dctVals.slice(1).slice().sort((a, b) => a - b);
  const median = acVals[Math.floor(acVals.length / 2)];

  let bits = '';
  for (let i = 0; i < 64; i++) {
    if (i === 0) {
      bits += '1';
    } else {
      bits += dctVals[i] >= median ? '1' : '0';
    }
  }

  let hex = '';
  for (let i = 0; i < 64; i += 4) {
    hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex;
}

/**
 * 计算中心区域 24-bin 归一化 RGB 颜色直方图签名（用于区分同版型不同配色的服装或加强同款校验）
 */
function computeColorSignature(rgbPixels: Uint8Array): number[] {
  const bins = new Array<number>(24).fill(0);
  const pixelCount = Math.floor(rgbPixels.length / 3);
  if (pixelCount === 0) return bins;

  for (let i = 0; i < rgbPixels.length; i += 3) {
    const rBin = Math.min(7, Math.floor(rgbPixels[i] / 32));
    const gBin = Math.min(7, Math.floor(rgbPixels[i + 1] / 32));
    const bBin = Math.min(7, Math.floor(rgbPixels[i + 2] / 32));
    bins[rBin]++;
    bins[8 + gBin]++;
    bins[16 + bBin]++;
  }

  const norm = Math.sqrt(bins.reduce((acc, v) => acc + v * v, 0)) || 1;
  return bins.map((v) => Number((v / norm).toFixed(4)));
}

export async function processImageBuffer(
  productId: string,
  imgBuffer: Buffer
): Promise<ImageSignature> {
  const safeId = productId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const fileName = `${safeId}.jpg`;
  const absPath = path.join(config.paths.imagesDir, fileName);

  // Save clean standardized JPEG for web preview and Excel embedding
  await sharp(imgBuffer)
    .resize(500, 500, { fit: 'cover' })
    .jpeg({ quality: 86 })
    .toFile(absPath);

  // 32x32 grayscale for 2D-DCT pHash
  const grayRaw = await sharp(imgBuffer)
    .resize(32, 32, { fit: 'fill' })
    .grayscale()
    .raw()
    .toBuffer();

  // Center-focused 48x48 RGB for garment color signature
  const colorRaw = await sharp(imgBuffer)
    .resize(64, 64, { fit: 'cover' })
    .extract({ left: 8, top: 8, width: 48, height: 48 })
    .removeAlpha()
    .raw()
    .toBuffer();

  const phash = compute2dDctPhash(new Uint8Array(grayRaw));
  const colorSig = JSON.stringify(computeColorSignature(new Uint8Array(colorRaw)));

  return {
    localRelativePath: `/uploads/images/${fileName}`,
    phash,
    colorSig,
  };
}

/**
 * 生成兜底占位商品图片（当远程图片防盗链失败或演示模式时确保主图与 pHash 完整可用）
 */
export async function generatePlaceholderImageBuffer(
  label: string,
  accentHex = '#7c2d12'
): Promise<Buffer> {
  const cleanText = label.replace(/[<>&"']/g, '').slice(0, 18);
  // Deterministic pattern seed from label so distinct styles have realistic distinct visual features,
  // while cross-store identical style labels produce matching garment graphics
  let hash = 0;
  for (let i = 0; i < cleanText.length; i++) {
    hash = (hash * 31 + cleanText.charCodeAt(i)) >>> 0;
  }
  const variant = hash % 6;

  let garmentSvg = '';
  if (cleanText.includes('PANTS')) {
    const wide = cleanText.includes('SWEAT') ? 18 : 0;
    garmentSvg = `
      <rect x="110" y="45" width="180" height="42" fill="${accentHex}"/>
      <polygon points="110,87 195,87 175,335 ${105 - wide},335" fill="${accentHex}"/>
      <polygon points="205,87 290,87 ${295 + wide},335 225,335" fill="${accentHex}"/>
      ${wide ? '<line x1="195" y1="52" x2="188" y2="115" stroke="#f8fafc" stroke-width="5"/>' : '<rect x="120" y="160" width="38" height="48" fill="#cbd5e1"/>'}
    `;
  } else if (cleanText.includes('WAFFLE')) {
    garmentSvg = `
      <rect x="75" y="70" width="250" height="240" rx="16" fill="${accentHex}"/>
      <rect x="30" y="85" width="55" height="190" rx="10" fill="${accentHex}"/>
      <rect x="315" y="85" width="55" height="190" rx="10" fill="${accentHex}"/>
      <line x1="95" y1="115" x2="305" y2="115" stroke="#e2e8f0" stroke-width="8"/>
      <line x1="95" y1="165" x2="305" y2="165" stroke="#e2e8f0" stroke-width="8"/>
      <line x1="95" y1="215" x2="305" y2="215" stroke="#e2e8f0" stroke-width="8"/>
      <line x1="95" y1="265" x2="305" y2="265" stroke="#e2e8f0" stroke-width="8"/>
    `;
  } else if (cleanText.includes('JACKET')) {
    garmentSvg = `
      <rect x="70" y="65" width="260" height="250" rx="12" fill="${accentHex}"/>
      <polygon points="140,65 200,125 260,65" fill="#f1f5f9"/>
      <line x1="200" y1="125" x2="200" y2="315" stroke="#f8fafc" stroke-width="7"/>
      <rect x="95" y="210" width="65" height="55" rx="6" fill="#f8fafc" fill-opacity="0.35"/>
      <rect x="240" y="210" width="65" height="55" rx="6" fill="#f8fafc" fill-opacity="0.35"/>
    `;
  } else if (cleanText.includes('HOODIE')) {
    garmentSvg = `
      <circle cx="200" cy="70" r="46" fill="${accentHex}"/>
      <rect x="75" y="95" width="250" height="225" rx="24" fill="${accentHex}"/>
      <polygon points="130,235 270,235 250,300 150,300" fill="#ffffff" fill-opacity="0.45"/>
      <circle cx="165" cy="160" r="18" fill="#fde047"/>
    `;
  } else if (cleanText.includes('DOWN')) {
    garmentSvg = `
      <rect x="65" y="55" width="270" height="265" rx="28" fill="${accentHex}"/>
      <rect x="65" y="105" width="270" height="12" fill="#94a3b8"/>
      <rect x="65" y="165" width="270" height="12" fill="#94a3b8"/>
      <rect x="65" y="225" width="270" height="12" fill="#94a3b8"/>
      <circle cx="255" cy="138" r="14" fill="#f8fafc"/>
    `;
  } else if (cleanText.includes('SHELL')) {
    garmentSvg = `
      <polygon points="65,60 335,60 315,320 85,320" fill="${accentHex}"/>
      <polygon points="65,60 335,60 200,195" fill="#0f172a"/>
      <rect x="188" y="60" width="24" height="260" fill="#38bdf8"/>
    `;
  } else {
    const cx = 110 + (variant * 28);
    garmentSvg = `
      <rect x="70" y="60" width="260" height="255" rx="18" fill="${accentHex}"/>
      <rect x="145" y="45" width="110" height="35" rx="8" fill="#f8fafc"/>
      <rect x="${cx}" y="135" width="95" height="95" rx="12" fill="#e2e8f0"/>
    `;
  }

  const svg = `
    <svg width="400" height="400" xmlns="http://www.w3.org/2000/svg">
      <rect width="400" height="400" fill="#f8fafc"/>
      ${garmentSvg}
      <text x="200" y="374" font-size="18" text-anchor="middle" fill="#334155" font-family="sans-serif">${cleanText}</text>
    </svg>
  `;
  return sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer();
}

export async function downloadAndSignImage(
  productId: string,
  imageUrl: string,
  fallbackTitle = '商品主图',
  fallbackColor = '#7c2d12'
): Promise<ImageSignature> {
  let buffer: Buffer | null = null;

  if (imageUrl && /^https?:\/\//i.test(imageUrl)) {
    for (let attempt = 1; attempt <= 3 && !buffer; attempt++) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        const resp = await fetch(imageUrl, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Referer: 'https://compass.jinritemai.com/',
          },
          signal: controller.signal,
        });
        clearTimeout(timeout);
        if (resp.ok) {
          const arr = await resp.arrayBuffer();
          if (arr.byteLength > 200) {
            buffer = Buffer.from(arr);
          }
        }
      } catch {
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 500 * attempt));
        }
      }
    }
  } else if (imageUrl && imageUrl.startsWith('data:image/')) {
    const base64Part = imageUrl.split(',')[1];
    if (base64Part) {
      buffer = Buffer.from(base64Part, 'base64');
    }
  }

  if (!buffer) {
    buffer = await generatePlaceholderImageBuffer(fallbackTitle, fallbackColor);
  }

  return processImageBuffer(productId, buffer);
}

function hammingDistanceHex(hexA: string, hexB: string): number {
  if (!hexA || !hexB || hexA.length !== 16 || hexB.length !== 16) return 64;
  let dist = 0;
  for (let i = 0; i < 16; i++) {
    let xor = parseInt(hexA[i], 16) ^ parseInt(hexB[i], 16);
    while (xor > 0) {
      dist += xor & 1;
      xor >>= 1;
    }
  }
  return dist;
}

function cosineSimilarity(sigA: string, sigB: string): number {
  try {
    const a: number[] = JSON.parse(sigA);
    const b: number[] = JSON.parse(sigB);
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 0;
    let dot = 0;
    for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
    return Math.max(0, Math.min(1, dot));
  } catch {
    return 0;
  }
}

/**
 * 计算两张商品主图的综合视觉相似度 (0 - 100)
 */
export function computeVisualSimilarity(
  phashA: string,
  colorSigA: string,
  phashB: string,
  colorSigB: string
): number {
  if (!phashA || !phashB) return 0;
  const dist = hammingDistanceHex(phashA, phashB);
  const phashScore = ((64 - dist) / 64) * 100;

  if (colorSigA && colorSigB) {
    const colorScore = cosineSimilarity(colorSigA, colorSigB) * 100;
    return Number((phashScore * 0.75 + colorScore * 0.25).toFixed(2));
  }
  return Number(phashScore.toFixed(2));
}

export async function resolveLocalImageDiskPath(localRelativePath: string): Promise<string | null> {
  if (!localRelativePath) return null;
  const fileName = path.basename(localRelativePath);
  const abs = path.join(config.paths.imagesDir, fileName);
  try {
    await fs.access(abs);
    return abs;
  } catch {
    return null;
  }
}
