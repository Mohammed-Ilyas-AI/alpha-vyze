import * as THREE from 'three';
import southAsia50m from '../../domain/southAsia50m.json';
import { NETWORK_CITIES } from '../../domain/syntheticNetwork';

/**
 * Procedural, displaced 3D relief of the Indian subcontinent for the Command Center map.
 * Coastlines and borders come from Natural Earth 50m polygons; the elevation model is schematic
 * (Himalaya, Karakoram, Western/Eastern Ghats, Deccan, Aravallis, Indo-Gangetic plain), not survey
 * data. Everything is generated in the browser: no downloaded imagery.
 */

export const BOUNDS = { minLng: 60, maxLng: 102, minLat: 4, maxLat: 40 };
export const C_LNG = 82;
export const C_LAT = 22.5;
const COS = Math.cos((C_LAT * Math.PI) / 180);
export const SEA_Y = -0.08;
const RES = 1024;

export function toWorld(lat: number, lng: number, y = 0): THREE.Vector3 {
  return new THREE.Vector3((lng - C_LNG) * COS, y, -(lat - C_LAT));
}

type Ring = number[][];
interface Feature {
  id?: string | number;
  properties?: { name?: string };
  geometry: { type: 'Polygon' | 'MultiPolygon'; coordinates: Ring[] | Ring[][] };
}

function hash2(x: number, y: number): number {
  const h = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return h - Math.floor(h);
}
function vnoise(x: number, y: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi);
  const b = hash2(xi + 1, yi);
  const c = hash2(xi, yi + 1);
  const d = hash2(xi + 1, yi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function fbm(x: number, y: number, oct = 5): number {
  let s = 0;
  let amp = 0.5;
  let f = 1;
  for (let o = 0; o < oct; o++) {
    s += amp * vnoise(x * f, y * f);
    f *= 2.03;
    amp *= 0.5;
  }
  return s;
}
const gauss = (d: number, w: number) => Math.exp(-(d * d) / (2 * w * w));
const ridge = (x: number, y: number) => 1 - Math.abs(fbm(x, y, 4) * 2 - 1);

function elevationAt(lng: number, lat: number): number {
  const n = fbm(lng * 0.55, lat * 0.55);
  const himalayaLat = lng < 88 ? 29.2 + 0.36 * (80 - lng) * (lng < 80 ? 1 : 0.35) : 27.9 + (lng - 88) * 0.05;
  const hBand = gauss(lat - himalayaLat - 1.4, 1.9) * (lng > 72 && lng < 97 ? 1 : 0.4);
  const himalaya = hBand * (0.75 + ridge(lng * 1.6, lat * 1.6) * 0.9);
  const karakoram = gauss(lat - 35, 2.2) * gauss(lng - 76.5, 3) * (0.7 + ridge(lng * 1.8, lat * 1.8) * 0.7);
  const westernGhats = gauss(lng - (73.2 + (20 - lat) * 0.2), 0.75) * (lat > 8 && lat < 21.5 ? 1 : 0) * (0.35 + ridge(lng * 3, lat * 3) * 0.35);
  const easternGhats = gauss(lng - (78.6 + (lat - 12) * 0.55), 1.0) * (lat > 11 && lat < 21 ? 1 : 0) * 0.26;
  const deccan = gauss(lat - 17, 4.2) * gauss(lng - 77, 3.6) * 0.3;
  const vindhya = gauss(lat - 23.3, 0.9) * (lng > 74 && lng < 83 ? 1 : 0) * 0.16;
  const aravalli = gauss(lng - (74 + (lat - 24.5) * 0.45), 0.9) * gauss(lat - 25.5, 2.4) * 0.25;
  const northeast = gauss(lat - 25.4, 1.6) * gauss(lng - 93.5, 1.8) * (0.3 + ridge(lng * 2.5, lat * 2.5) * 0.3);
  const plains = gauss(lat - 26.2, 1.8) * (lng > 75 && lng < 89 ? 1 : 0) * -0.18;
  return Math.max(0, 0.08 + n * 0.22 + himalaya * 1.25 + karakoram + westernGhats + easternGhats + deccan + vindhya + aravalli + northeast + plains);
}

export interface TerrainData {
  heights: Float32Array; // RES x RES world-space y
  india: Float32Array; // 0..1 India mask
  color: THREE.CanvasTexture;
  emissive: THREE.CanvasTexture;
  normal: THREE.CanvasTexture;
}

let cached: TerrainData | null = null;

const px = (lng: number, lat: number): [number, number] => [
  ((lng - BOUNDS.minLng) / (BOUNDS.maxLng - BOUNDS.minLng)) * RES,
  ((BOUNDS.maxLat - lat) / (BOUNDS.maxLat - BOUNDS.minLat)) * RES,
];

function drawMask(fillIndia: string, fillOther: string | null): HTMLCanvasElement {
  const cv = document.createElement('canvas');
  cv.width = cv.height = RES;
  const ctx = cv.getContext('2d')!;
  const features = (southAsia50m as unknown as { features: Feature[] }).features;
  for (const f of features) {
    const isIndia = String(f.id) === '356' || f.properties?.name === 'India';
    const fill = isIndia ? fillIndia : fillOther;
    if (!fill) continue;
    const polys = (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates) as Ring[][];
    ctx.fillStyle = fill;
    for (const poly of polys) {
      ctx.beginPath();
      for (const ring of poly) {
        ring.forEach(([lng, lat], i) => (i === 0 ? ctx.moveTo(...px(lng, lat)) : ctx.lineTo(...px(lng, lat))));
        ctx.closePath();
      }
      ctx.fill('evenodd');
    }
  }
  return cv;
}

function blurred(src: HTMLCanvasElement, r: number): Uint8ClampedArray {
  const cv = document.createElement('canvas');
  cv.width = cv.height = RES;
  const ctx = cv.getContext('2d')!;
  ctx.filter = `blur(${r}px)`;
  ctx.drawImage(src, 0, 0);
  return ctx.getImageData(0, 0, RES, RES).data;
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export function buildTerrainData(): TerrainData {
  if (cached) return cached;
  const landCv = drawMask('#fff', '#fff');
  const indiaCv = drawMask('#fff', null);
  const land = blurred(landCv, 2.2);
  const indiaPx = blurred(indiaCv, 0.8);
  const heights = new Float32Array(RES * RES);
  const india = new Float32Array(RES * RES);
  const elev = new Float32Array(RES * RES);
  const landF = new Float32Array(RES * RES);

  for (let y = 0; y < RES; y++) {
    const lat = BOUNDS.maxLat - (y / (RES - 1)) * (BOUNDS.maxLat - BOUNDS.minLat);
    for (let x = 0; x < RES; x++) {
      const lng = BOUNDS.minLng + (x / (RES - 1)) * (BOUNDS.maxLng - BOUNDS.minLng);
      const i = y * RES + x;
      const m = land[i * 4] / 255;
      landF[i] = m;
      india[i] = indiaPx[i * 4] / 255;
      const e = m > 0.02 ? elevationAt(lng, lat) : 0;
      elev[i] = e;
      const hl = 0.24 + e * 0.95;
      const shallow = fbm(lng * 0.8, lat * 0.8, 3) * 0.05;
      heights[i] = SEA_Y - 0.04 + shallow + (hl - SEA_Y + 0.04) * smooth(0.32, 0.62, m);
    }
  }

  // Colour (albedo) map.
  const colCv = document.createElement('canvas');
  colCv.width = colCv.height = RES;
  const cctx = colCv.getContext('2d')!;
  const img = cctx.createImageData(RES, RES);
  const mix = (a: number[], b: number[], t: number) => a.map((v, k) => v + (b[k] - v) * Math.max(0, Math.min(1, t)));
  const DESERT = [196, 166, 118];
  const DRY = [146, 128, 88];
  const PLAIN = [104, 116, 64];
  const FARM = [122, 128, 70];
  const FOREST = [38, 70, 36];
  const ROCK = [116, 104, 92];
  const SNOW = [242, 246, 252];
  const SEA_DEEP = [10, 22, 38];
  const SEA_SHALLOW = [22, 52, 74];
  for (let y = 0; y < RES; y++) {
    const lat = BOUNDS.maxLat - (y / (RES - 1)) * (BOUNDS.maxLat - BOUNDS.minLat);
    for (let x = 0; x < RES; x++) {
      const lng = BOUNDS.minLng + (x / (RES - 1)) * (BOUNDS.maxLng - BOUNDS.minLng);
      const i = y * RES + x;
      const m = landF[i];
      let col: number[];
      if (m < 0.45) {
        const shallow = smooth(0.0, 0.45, m);
        col = mix(SEA_DEEP, SEA_SHALLOW, shallow * 0.9 + (fbm(lng * 1.5, lat * 1.5, 3) - 0.5) * 0.15);
      } else {
        const e = elev[i];
        const h = Math.min(1, e / 1.5);
        const n = fbm(lng * 2.4, lat * 2.4);
        const fine = vnoise(lng * 22, lat * 22);
        const desert = gauss(lng - 71.3, 3.0) * gauss(lat - 26.6, 3.4);
        const wet =
          gauss(lng - (73.6 + (20 - lat) * 0.22), 1.1) * (lat < 21 ? 1 : 0) +
          gauss(lat - 25.5, 2.4) * (lng > 89 ? 1 : 0) +
          gauss(lng - 82.5, 3) * gauss(lat - 21, 3) * 0.75 +
          gauss(lat - 29.6, 1.1) * (lng > 76 && lng < 89 ? 0.8 : 0) +
          gauss(lat - 10.5, 2.2) * gauss(lng - 76.6, 1.4) * 0.8;
        const farm = gauss(lat - 26.5, 2.2) * (lng > 74 && lng < 89 ? 1 : 0);
        col = mix(PLAIN, DRY, 0.32 + (n - 0.5) * 1.0);
        col = mix(col, FARM, farm * (0.5 + fine * 0.5));
        col = mix(col, FOREST, wet * (0.7 + n * 0.5));
        col = mix(col, DESERT, desert * 1.35);
        col = mix(col, ROCK, (h - 0.42) / 0.22);
        col = mix(col, SNOW, (h - 0.66) / 0.14 + (fine - 0.5) * 0.4);
        const v = 1.12 + fine * 0.2;
        col = col.map((c) => c * v);
        const isIndia = india[i];
        if (isIndia < 0.5) {
          const g = (col[0] + col[1] + col[2]) / 3;
          col = col.map((c) => (c * 0.45 + g * 0.55) * 0.62);
        }
      }
      img.data[i * 4] = Math.min(255, col[0]);
      img.data[i * 4 + 1] = Math.min(255, col[1]);
      img.data[i * 4 + 2] = Math.min(255, col[2]);
      img.data[i * 4 + 3] = 255;
    }
  }
  cctx.putImageData(img, 0, 0);
  // Rivers.
  const RIVERS: number[][][] = [
    [[78.9, 30.9], [78.3, 29.9], [79.6, 27.6], [80.3, 26.5], [81.9, 25.4], [83.0, 25.3], [85.1, 25.6], [87.3, 25.2], [88.2, 24.2], [88.9, 22.2]],
    [[95.4, 27.8], [93.9, 26.8], [92.0, 26.3], [90.6, 26.2], [89.8, 25.4], [89.9, 24.0]],
    [[73.6, 19.9], [76.0, 19.3], [78.6, 18.9], [80.3, 18.3], [81.8, 16.9], [82.3, 16.6]],
    [[73.7, 18.0], [75.7, 16.6], [77.9, 16.3], [80.6, 16.2], [81.0, 15.8]],
    [[81.6, 22.7], [79.9, 23.0], [77.5, 22.6], [75.0, 22.1], [73.0, 21.7]],
    [[77.3, 30.5], [77.2, 28.6], [78.0, 27.2], [79.4, 26.0], [81.9, 25.4]],
    [[75.9, 12.4], [77.5, 12.2], [78.8, 11.0], [79.8, 10.9]],
    [[74.0, 31.5], [72.6, 30.0], [71.0, 27.5], [69.0, 25.0], [67.8, 24.0]],
  ];
  cctx.lineCap = 'round';
  cctx.lineJoin = 'round';
  cctx.strokeStyle = 'rgba(70, 120, 165, 0.9)';
  cctx.lineWidth = 1.4;
  for (const r of RIVERS) {
    cctx.beginPath();
    r.forEach(([lng, lat], j) => (j === 0 ? cctx.moveTo(...px(lng, lat)) : cctx.lineTo(...px(lng, lat))));
    cctx.stroke();
  }
  const color = new THREE.CanvasTexture(colCv);
  color.colorSpace = THREE.SRGBColorSpace;
  color.anisotropy = 8;

  // Emissive: highways, town lights and city glows, India only.
  const emCv = document.createElement('canvas');
  emCv.width = emCv.height = RES * 2;
  const ectx = emCv.getContext('2d')!;
  ectx.scale(2, 2);
  ectx.fillStyle = '#000';
  ectx.fillRect(0, 0, RES, RES);
  ectx.lineCap = 'round';
  const cities = NETWORK_CITIES;
  const road = (a: { lat: number; lng: number }, b: { lat: number; lng: number }, w: number, alpha: number) => {
    const [x0, y0] = px(a.lng, a.lat);
    const [x1, y1] = px(b.lng, b.lat);
    const L = Math.hypot(x1 - x0, y1 - y0);
    const mx = (x0 + x1) / 2 + (hash2(x0, y1) - 0.5) * L * 0.2;
    const my = (y0 + y1) / 2 + (hash2(y0, x1) - 0.5) * L * 0.2;
    ectx.strokeStyle = `rgba(255, 186, 84, ${alpha})`;
    ectx.lineWidth = w;
    ectx.beginPath();
    ectx.moveTo(x0, y0);
    ectx.quadraticCurveTo(mx, my, x1, y1);
    ectx.stroke();
  };
  for (let i = 0; i < cities.length; i++) {
    const near = cities
      .map((c, j) => ({ j, d: Math.hypot(c.lat - cities[i].lat, c.lng - cities[i].lng) }))
      .filter((o) => o.j !== i)
      .sort((p, q) => p.d - q.d)
      .slice(0, 3);
    for (const o of near) if (o.j > i || o.d > 3) road(cities[i], cities[o.j], o.d < 4 ? 1.1 : 0.8, o.d < 4 ? 0.75 : 0.45);
  }
  for (let t = 0; t < 9000; t++) {
    const lng = BOUNDS.minLng + hash2(t, 1.7) * (BOUNDS.maxLng - BOUNDS.minLng);
    const lat = BOUNDS.minLat + hash2(3.1, t) * (BOUNDS.maxLat - BOUNDS.minLat);
    const nearW = cities.reduce((m, c) => Math.max(m, gauss(Math.hypot(c.lng - lng, c.lat - lat), 1.5) * c.weight), 0);
    if (hash2(t, t * 0.37) > 0.22 + nearW * 0.7) continue;
    const [x, y] = px(lng, lat);
    ectx.fillStyle = `rgba(255, 206, 130, ${0.25 + nearW * 0.6})`;
    ectx.fillRect(x, y, 0.9, 0.9);
  }
  for (const c of cities) {
    const [x, y] = px(c.lng, c.lat);
    const r = 5 + c.weight * 9;
    const g = ectx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, 'rgba(255, 236, 190, 0.7)');
    g.addColorStop(0.3, 'rgba(255, 190, 96, 0.55)');
    g.addColorStop(1, 'rgba(255, 150, 60, 0)');
    ectx.fillStyle = g;
    ectx.beginPath();
    ectx.arc(x, y, r, 0, Math.PI * 2);
    ectx.fill();
  }
  ectx.setTransform(1, 0, 0, 1, 0, 0);
  ectx.globalCompositeOperation = 'destination-in';
  ectx.drawImage(indiaCv, 0, 0, RES * 2, RES * 2);
  ectx.globalCompositeOperation = 'destination-over';
  ectx.fillStyle = '#000';
  ectx.fillRect(0, 0, RES * 2, RES * 2);
  // Coast / border glow line around India.
  ectx.globalCompositeOperation = 'source-over';
  const emissive = new THREE.CanvasTexture(emCv);
  emissive.colorSpace = THREE.SRGBColorSpace;
  emissive.anisotropy = 8;

  // Fine-detail normal map from elevation + high-frequency noise.
  const nCv = document.createElement('canvas');
  nCv.width = nCv.height = RES;
  const nctx = nCv.getContext('2d')!;
  const nimg = nctx.createImageData(RES, RES);
  const detail = new Float32Array(RES * RES);
  for (let y = 0; y < RES; y++) {
    for (let x = 0; x < RES; x++) {
      const i = y * RES + x;
      detail[i] = landF[i] > 0.4 ? elev[i] * 1.0 + vnoise(x * 0.35, y * 0.35) * 0.05 + vnoise(x * 0.9, y * 0.9) * 0.02 : 0;
    }
  }
  for (let y = 0; y < RES; y++) {
    for (let x = 0; x < RES; x++) {
      const i = y * RES + x;
      const dx = detail[y * RES + Math.min(RES - 1, x + 1)] - detail[y * RES + Math.max(0, x - 1)];
      const dy = detail[Math.max(0, y - 1) * RES + x] - detail[Math.min(RES - 1, y + 1) * RES + x];
      const k = 9;
      let nx = -dx * k;
      let ny = -dy * k;
      let nz = 1;
      const l = Math.hypot(nx, ny, nz);
      nx /= l;
      ny /= l;
      nz /= l;
      nimg.data[i * 4] = (nx * 0.5 + 0.5) * 255;
      nimg.data[i * 4 + 1] = (ny * 0.5 + 0.5) * 255;
      nimg.data[i * 4 + 2] = (nz * 0.5 + 0.5) * 255;
      nimg.data[i * 4 + 3] = 255;
    }
  }
  nctx.putImageData(nimg, 0, 0);
  const normal = new THREE.CanvasTexture(nCv);

  cached = { heights, india, color, emissive, normal };
  return cached;
}

/** World-space terrain height at (lat, lng), bilinear. */
export function heightAt(data: TerrainData, lat: number, lng: number): number {
  const fx = ((lng - BOUNDS.minLng) / (BOUNDS.maxLng - BOUNDS.minLng)) * (RES - 1);
  const fy = ((BOUNDS.maxLat - lat) / (BOUNDS.maxLat - BOUNDS.minLat)) * (RES - 1);
  const x0 = Math.max(0, Math.min(RES - 2, Math.floor(fx)));
  const y0 = Math.max(0, Math.min(RES - 2, Math.floor(fy)));
  const tx = Math.max(0, Math.min(1, fx - x0));
  const ty = Math.max(0, Math.min(1, fy - y0));
  const h = data.heights;
  const a = h[y0 * RES + x0];
  const b = h[y0 * RES + x0 + 1];
  const c = h[(y0 + 1) * RES + x0];
  const d = h[(y0 + 1) * RES + x0 + 1];
  return a + (b - a) * tx + (c - a) * ty + (a - b - c + d) * tx * ty;
}

/** Displaced terrain mesh covering BOUNDS. */
export function buildTerrainMesh(data: TerrainData): THREE.Mesh {
  const segX = 420;
  const segZ = 360;
  const w = (BOUNDS.maxLng - BOUNDS.minLng) * COS;
  const h = BOUNDS.maxLat - BOUNDS.minLat;
  const geo = new THREE.PlaneGeometry(w, h, segX, segZ);
  geo.rotateX(-Math.PI / 2);
  const center = toWorld((BOUNDS.minLat + BOUNDS.maxLat) / 2, (BOUNDS.minLng + BOUNDS.maxLng) / 2);
  geo.translate(center.x, 0, center.z);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const lng = x / COS + C_LNG;
    const lat = -z + C_LAT;
    pos.setY(i, heightAt(data, lat, lng));
  }
  geo.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({
    map: data.color,
    emissiveMap: data.emissive,
    emissive: new THREE.Color(1, 1, 1),
    emissiveIntensity: 0.75,
    normalMap: data.normal,
    normalScale: new THREE.Vector2(0.9, 0.9),
    roughness: 0.92,
    metalness: 0.02,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.castShadow = true;
  return mesh;
}

let windowTex: THREE.CanvasTexture | null = null;
function getWindowTexture(): THREE.CanvasTexture {
  if (windowTex) return windowTex;
  const cv = document.createElement('canvas');
  cv.width = 64;
  cv.height = 128;
  const ctx = cv.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, 64, 128);
  for (let y = 4; y < 124; y += 6) {
    for (let x = 4; x < 60; x += 6) {
      const r = hash2(x, y);
      if (r > 0.42) continue;
      ctx.fillStyle = r < 0.08 ? 'rgba(170,220,255,0.95)' : `rgba(255,${200 + Math.floor(r * 50)},140,${0.55 + r})`;
      ctx.fillRect(x, y, 3, 3);
    }
  }
  windowTex = new THREE.CanvasTexture(cv);
  windowTex.colorSpace = THREE.SRGBColorSpace;
  windowTex.magFilter = THREE.NearestFilter;
  return windowTex;
}

/** Instanced skyscraper clusters at major cities, height by city weight. */
export function buildCityClusters(data: TerrainData): THREE.InstancedMesh {
  const box = new THREE.BoxGeometry(1, 1, 1);
  box.translate(0, 0.5, 0);
  const mat = new THREE.MeshStandardMaterial({
    color: 0x8fa3b8,
    roughness: 0.35,
    metalness: 0.55,
    emissiveMap: getWindowTexture(),
    emissive: new THREE.Color(1.15, 1.05, 0.9),
    emissiveIntensity: 1,
  });
  const items: Array<{ x: number; z: number; y: number; w: number; d: number; h: number; tint: number }> = [];
  let seed = 7;
  const rnd = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (const c of NETWORK_CITIES) {
    const count = Math.round(10 + c.weight * c.weight * 70);
    const radius = 0.12 + c.weight * 0.34;
    for (let k = 0; k < count; k++) {
      const a = rnd() * Math.PI * 2;
      const r = Math.pow(rnd(), 0.8) * radius;
      const lat = c.lat + Math.sin(a) * r;
      const lng = c.lng + (Math.cos(a) * r) / COS;
      const centre = 1 - r / radius;
      const base = toWorld(lat, lng);
      items.push({
        x: base.x,
        z: base.z,
        y: heightAt(data, lat, lng) - 0.01,
        w: 0.022 + rnd() * 0.035,
        d: 0.022 + rnd() * 0.035,
        h: 0.03 + (0.08 + c.weight * 0.6) * Math.pow(centre, 1.6) * (0.35 + rnd() * 0.9),
        tint: rnd(),
      });
    }
  }
  const mesh = new THREE.InstancedMesh(box, mat, items.length);
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const col = new THREE.Color();
  items.forEach((it, i) => {
    m.compose(new THREE.Vector3(it.x, it.y, it.z), q, new THREE.Vector3(it.w, it.h, it.d));
    mesh.setMatrixAt(i, m);
    col.setHSL(0.58 + it.tint * 0.06, 0.12 + it.tint * 0.1, 0.55 + it.tint * 0.25);
    mesh.setColorAt(i, col);
  });
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}
