import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Compass,
  Expand,
  Minimize2,
  Minus,
  Plus,
  RotateCcw,
  X,
} from 'lucide-react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import * as topojson from 'topojson-client';
import worldAtlas110m from 'world-atlas/countries-110m.json';
import southAsia50m from '../domain/southAsia50m.json';
import type {
  BankScope,
  RiskHotspotRecord,
  RiskSignalArc,
  Severity,
  TenantId,
  WorkspaceSnapshot,
} from '../domain/types';

export type Map3DViewMode = 'india' | 'global' | 'banks';

interface MultiBankMapProps {
  snapshot: WorkspaceSnapshot;
  selectedHotspotId: string | null;
  selectedCaseId: string | null;
  bankScope: BankScope;
  onSelectBankScope: (scope: BankScope) => void;
  onSelectHotspot: (hotspot: RiskHotspotRecord) => void;
}

interface ProjectedOverlayPin {
  hotspot: RiskHotspotRecord;
  x: number;
  y: number;
  visible: boolean;
}

interface ProjectedBoundaryPin {
  x: number;
  y: number;
  visible: boolean;
}

const INDIA_CENTER_LNG = 79.5;
const INDIA_CENTER_LAT = 20.6;
const TERRAIN_SCALE_X = 1.06;
const TERRAIN_SCALE_Z = 1.14;
const GLOBE_RADIUS = 11.5;
const UNKNOWN_BOUNDARY_COORDS = { lat: 14.8, lng: 92.4 };

type GeoPolygonCoords = number[][][];
interface GeoFeature {
  id?: string | number;
  properties?: { name?: string };
  geometry: {
    type: 'Polygon' | 'MultiPolygon';
    coordinates: GeoPolygonCoords | GeoPolygonCoords[];
  };
}

/** Converts (lat, lng) to 3D planar terrain coordinates (India / Banks 3D relief mode). */
function latLngToTerrain3D(lat: number, lng: number, y = 0.78): THREE.Vector3 {
  const cosLat = Math.cos((INDIA_CENTER_LAT * Math.PI) / 180);
  const x = (lng - INDIA_CENTER_LNG) * TERRAIN_SCALE_X * cosLat;
  const z = -(lat - INDIA_CENTER_LAT) * TERRAIN_SCALE_Z;
  return new THREE.Vector3(x, y, z);
}

/** Converts (lat, lng) to 3D spherical coordinates (Global 3D Earth Globe mode). */
function latLngToGlobe3D(lat: number, lng: number, radius = GLOBE_RADIUS): THREE.Vector3 {
  const phi = ((90 - lat) * Math.PI) / 180;
  const theta = ((lng + 180) * Math.PI) / 180;
  const x = -radius * Math.sin(phi) * Math.cos(theta);
  const y = radius * Math.cos(phi);
  const z = radius * Math.sin(phi) * Math.sin(theta);
  return new THREE.Vector3(x, y, z);
}

function severityHex(sev: Severity | 'NORMAL'): number {
  if (sev === 'CRITICAL' || sev === 'HIGH') return 0xff3b4e;
  if (sev === 'MEDIUM') return 0xfbbf24;
  if (sev === 'LOW') return 0x22d3ee;
  return 0x38e1ff;
}

function severityBadgeClasses(sev: Severity | 'NORMAL'): string {
  if (sev === 'CRITICAL' || sev === 'HIGH') {
    return 'bg-[#FF3B4E]/15 text-[#FF8A95] border-[#FF3B4E]/40';
  }
  if (sev === 'MEDIUM') {
    return 'bg-[#FBBF24]/15 text-[#FCD34D] border-[#FBBF24]/40';
  }
  if (sev === 'LOW') {
    return 'bg-[#22D3EE]/15 text-[#67E8F9] border-[#22D3EE]/40';
  }
  return 'bg-[#34D399]/15 text-[#6EE7B7] border-[#34D399]/40';
}

let cachedGlobeTexture: THREE.CanvasTexture | null = null;
let cachedWorldFeatures: GeoFeature[] | null = null;

function getWorld110mFeatures(): GeoFeature[] {
  if (cachedWorldFeatures) return cachedWorldFeatures;
  const topo = worldAtlas110m as unknown as Parameters<typeof topojson.feature>[0];
  const objs = (worldAtlas110m as unknown as { objects: { countries: Parameters<typeof topojson.feature>[1] } }).objects;
  const fc = topojson.feature(topo, objs.countries) as unknown as { features: GeoFeature[] };
  cachedWorldFeatures = fc.features;
  return cachedWorldFeatures;
}

/** Generates a crisp 4K light-banking equirectangular texture from real Natural Earth 110m polygons. */
function getLightBankingGlobeTexture(): THREE.CanvasTexture {
  if (cachedGlobeTexture) return cachedGlobeTexture;

  const canvas = document.createElement('canvas');
  canvas.width = 2048;
  canvas.height = 1024;
  const ctx = canvas.getContext('2d')!;

  // Crisp enterprise light-blue ocean
  const grad = ctx.createLinearGradient(0, 0, 0, canvas.height);
  grad.addColorStop(0, '#020A16');
  grad.addColorStop(0.5, '#05142A');
  grad.addColorStop(1, '#020A16');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Subtle lat/lng graticule lines
  ctx.strokeStyle = 'rgba(56, 225, 255, 0.07)';
  ctx.lineWidth = 1;
  for (let lng = -180; lng <= 180; lng += 20) {
    const x = ((lng + 180) / 360) * canvas.width;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, canvas.height);
    ctx.stroke();
  }
  for (let lat = -80; lat <= 80; lat += 20) {
    const y = ((90 - lat) / 180) * canvas.height;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(canvas.width, y);
    ctx.stroke();
  }

  const features = getWorld110mFeatures();
  const drawRings = (rings: GeoPolygonCoords, isIndia: boolean) => {
    ctx.beginPath();
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i++) {
        const [lng, lat] = ring[i];
        const x = ((lng + 180) / 360) * canvas.width;
        const y = ((90 - lat) / 180) * canvas.height;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
    }
    ctx.fillStyle = isIndia ? '#16324F' : '#0C1B2E';
    ctx.fill();
    ctx.strokeStyle = isIndia ? '#38E1FF' : '#1E3A5A';
    ctx.lineWidth = isIndia ? 2.6 : 1.1;
    ctx.stroke();
  };

  for (const feat of features) {
    if (!feat.geometry) continue;
    const isIndia = String(feat.id) === '356' || feat.properties?.name === 'India';
    if (feat.geometry.type === 'Polygon') {
      drawRings(feat.geometry.coordinates as GeoPolygonCoords, isIndia);
    } else if (feat.geometry.type === 'MultiPolygon') {
      for (const poly of feat.geometry.coordinates as GeoPolygonCoords[]) {
        drawRings(poly, isIndia);
      }
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  cachedGlobeTexture = tex;
  return tex;
}

// Lng/lat window covered by the relief texture (shape-space UVs are remapped onto it).
const RELIEF_BOUNDS = { minLng: 60, maxLng: 102, minLat: 4, maxLat: 40 };
let cachedReliefTexture: THREE.CanvasTexture | null = null;

function hash2(x: number, y: number): number {
  const h = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return h - Math.floor(h);
}
function valueNoise(x: number, y: number): number {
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
function fbm(x: number, y: number): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  for (let o = 0; o < 5; o++) {
    sum += amp * valueNoise(x * freq, y * freq);
    freq *= 2.03;
    amp *= 0.5;
  }
  return sum;
}
const gauss = (d: number, w: number) => Math.exp(-(d * d) / (2 * w * w));

/**
 * Schematic elevation model of the subcontinent (not survey data): Himalayan arc, Western and
 * Eastern Ghats, Deccan plateau, Aravallis and the Indo-Gangetic plain, roughened with fBm.
 */
function elevationAt(lng: number, lat: number): number {
  const n = fbm(lng * 0.55, lat * 0.55);
  // Himalayan arc: a ridge following roughly lat = 28 + 0.32·(80 − lng) in the west, flattening east.
  const himalayaLat = lng < 88 ? 29.2 + 0.36 * (80 - lng) * (lng < 80 ? 1 : 0.35) : 27.9 + (lng - 88) * 0.05;
  const himalaya = gauss(lat - himalayaLat - 1.4, 1.9) * (lng > 72 && lng < 97 ? 1 : 0.4) * 1.15;
  const karakoram = gauss(lat - 35, 2.2) * gauss(lng - 76.5, 3) * 1.0;
  const westernGhats = gauss(lng - (73.2 + (20 - lat) * 0.2), 0.75) * (lat > 8 && lat < 21.5 ? 1 : 0) * 0.55;
  const easternGhats = gauss(lng - (78.6 + (lat - 12) * 0.55), 1.0) * (lat > 11 && lat < 21 ? 1 : 0) * 0.28;
  const deccan = gauss(lat - 17, 4.2) * gauss(lng - 77, 3.6) * 0.32;
  const aravalli = gauss(lng - (74 + (lat - 24.5) * 0.45), 0.9) * gauss(lat - 25.5, 2.4) * 0.25;
  const northeast = gauss(lat - 25.4, 1.6) * gauss(lng - 93.5, 1.8) * 0.45;
  const plains = gauss(lat - 26.2, 1.8) * (lng > 75 && lng < 89 ? 1 : 0) * -0.18;
  return Math.max(0, 0.12 + n * 0.32 + himalaya + karakoram + westernGhats + easternGhats + deccan + aravalli + northeast + plains);
}

// Major cities (approximate public coordinates) used only to paint the night-lights / road layer.
const LIGHT_CITIES: Array<[number, number, number]> = [
  // [lng, lat, weight]
  [77.21, 28.61, 1.0], [72.88, 19.08, 1.0], [77.59, 12.97, 0.9], [80.27, 13.08, 0.9], [88.36, 22.57, 0.9],
  [78.49, 17.39, 0.85], [73.86, 18.52, 0.7], [72.57, 23.02, 0.7], [75.79, 26.91, 0.6], [80.95, 26.85, 0.6],
  [75.86, 22.72, 0.5], [77.41, 23.26, 0.5], [79.09, 21.15, 0.5], [85.14, 25.6, 0.5], [85.82, 20.3, 0.45],
  [76.27, 9.93, 0.45], [76.96, 11.0, 0.45], [78.12, 9.93, 0.4], [83.3, 17.69, 0.45], [91.74, 26.14, 0.45],
  [74.87, 31.63, 0.4], [76.78, 30.73, 0.45], [73.02, 26.24, 0.35], [70.8, 22.3, 0.35], [72.83, 21.17, 0.5],
  [80.33, 26.45, 0.45], [83.0, 25.32, 0.4], [86.18, 22.8, 0.35], [81.63, 21.25, 0.35], [74.12, 15.5, 0.3],
  [75.34, 31.33, 0.3], [94.9, 27.48, 0.25], [93.94, 24.81, 0.25], [79.13, 12.92, 0.3], [79.83, 11.94, 0.3],
];
// Highway skeleton between those cities (indices into LIGHT_CITIES).
const LIGHT_ROADS: Array<[number, number]> = [
  [0, 7], [7, 6 + 0], [0, 9], [9, 25], [25, 26], [26, 13], [13, 4], [4, 14], [14, 18], [18, 5], [5, 2], [2, 3], [3, 33], [33, 34],
  [34, 17], [17, 15], [15, 16], [16, 2], [2, 6], [6, 1], [1, 24], [24, 7], [7, 22], [22, 23], [23, 24], [1, 29], [29, 2],
  [0, 21], [21, 20], [21, 30], [0, 8], [8, 11], [11, 12], [12, 5], [12, 28], [28, 14], [8, 10], [10, 11], [10, 1], [4, 19],
  [19, 31], [19, 32], [4, 27], [27, 13], [28, 18], [3, 18], [9, 8], [12, 6], [16, 17],
];
// Simplified river courses (lng, lat polylines) for the blue drainage lines.
const LIGHT_RIVERS: number[][][] = [
  [[78.9, 30.9], [78.3, 29.9], [79.6, 27.6], [80.3, 26.5], [81.9, 25.4], [83.0, 25.3], [85.1, 25.6], [87.3, 25.2], [88.2, 24.2], [88.9, 22.2]],
  [[95.4, 27.8], [93.9, 26.8], [92.0, 26.3], [90.6, 26.2], [89.8, 25.4], [89.9, 24.0]],
  [[73.6, 19.9], [76.0, 19.3], [78.6, 18.9], [80.3, 18.3], [81.8, 16.9], [82.3, 16.6]],
  [[73.7, 18.0], [75.7, 16.6], [77.9, 16.3], [80.6, 16.2], [81.0, 15.8]],
  [[81.6, 22.7], [79.9, 23.0], [77.5, 22.6], [75.0, 22.1], [73.0, 21.7]],
  [[77.3, 30.5], [77.2, 28.6], [78.0, 27.2], [79.4, 26.0], [81.9, 25.4]],
];

/** Natural relief texture after the reference plate: desert west, forested ghats and north-east,
 *  snow on the Himalaya, hill-shading from the north-west. Roads and city lights go to a separate
 *  emissive map so they glow at night without tinting the land. */
function getIndiaReliefTexture(size: number): THREE.CanvasTexture {
  if (cachedReliefTexture) return cachedReliefTexture;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const { minLng, maxLng, minLat, maxLat } = RELIEF_BOUNDS;
  const elev = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const lat = maxLat - (y / (size - 1)) * (maxLat - minLat);
    for (let x = 0; x < size; x++) {
      const lng = minLng + (x / (size - 1)) * (maxLng - minLng);
      elev[y * size + x] = elevationAt(lng, lat);
    }
  }
  const lx = -0.62;
  const ly = -0.55;
  const lz = 0.56;
  const mix = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i] - v) * Math.max(0, Math.min(1, t)));
  const DESERT = [176, 150, 112];
  const DRY = [128, 112, 82];
  const PLAIN = [96, 100, 66];
  const FOREST = [46, 74, 40];
  const ROCK = [112, 100, 88];
  const SNOW = [236, 240, 246];
  for (let y = 0; y < size; y++) {
    const lat = maxLat - (y / (size - 1)) * (maxLat - minLat);
    for (let x = 0; x < size; x++) {
      const lng = minLng + (x / (size - 1)) * (maxLng - minLng);
      const i = y * size + x;
      const e = elev[i];
      const ex = elev[y * size + Math.min(size - 1, x + 1)] - elev[y * size + Math.max(0, x - 1)];
      const ey = elev[Math.min(size - 1, y + 1) * size + x] - elev[Math.max(0, y - 1) * size + x];
      const k = 30;
      let nx = -ex * k;
      let ny = -ey * k;
      let nz = 1;
      const len = Math.hypot(nx, ny, nz);
      nx /= len;
      ny /= len;
      nz /= len;
      const shade = Math.max(0, nx * lx + ny * ly + nz * lz);
      const h = Math.min(1, e / 1.45);
      const n = fbm(lng * 2.4, lat * 2.4);
      // Biome weights from geography: Thar desert (west), wet forests (ghats, north-east, east), plains elsewhere.
      const desert = gauss(lng - 71.5, 3.2) * gauss(lat - 26.5, 3.6);
      const wet =
        gauss(lng - (73.6 + (20 - lat) * 0.22), 1.1) * (lat < 21 ? 1 : 0) +
        gauss(lat - 25.5, 2.4) * (lng > 89 ? 1 : 0) +
        gauss(lng - 82.5, 3) * gauss(lat - 21, 3) * 0.7 +
        gauss(lat - 29.5, 1.2) * (lng > 76 && lng < 89 ? 0.8 : 0);
      let col = mix(PLAIN, DRY, 0.35 + (n - 0.5) * 0.9);
      col = mix(col, FOREST, wet * (0.75 + n * 0.4));
      col = mix(col, DESERT, desert * 1.3);
      col = mix(col, ROCK, (h - 0.45) / 0.25);
      col = mix(col, SNOW, (h - 0.7) / 0.18);
      const lit = 0.32 + shade * 0.92;
      img.data[i * 4] = Math.min(255, col[0] * lit);
      img.data[i * 4 + 1] = Math.min(255, col[1] * lit);
      img.data[i * 4 + 2] = Math.min(255, col[2] * lit);
      img.data[i * 4 + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const px = (lng: number, lat: number): [number, number] => [
    ((lng - minLng) / (maxLng - minLng)) * size,
    ((maxLat - lat) / (maxLat - minLat)) * size,
  ];
  // Rivers: thin desaturated blue.
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(92, 150, 205, 0.85)';
  ctx.lineWidth = Math.max(1, size / 700);
  for (const river of LIGHT_RIVERS) {
    ctx.beginPath();
    river.forEach(([lng, lat], j) => (j === 0 ? ctx.moveTo(...px(lng, lat)) : ctx.lineTo(...px(lng, lat))));
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  applyReliefUv(tex);
  cachedReliefTexture = tex;
  return tex;
}

let cachedLightsTexture: THREE.CanvasTexture | null = null;
/** Night-lights emissive layer: golden highways (slightly meandering) and city glows. */
function getIndiaLightsTexture(size: number): THREE.CanvasTexture {
  if (cachedLightsTexture) return cachedLightsTexture;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, size, size);
  const { minLng, maxLng, minLat, maxLat } = RELIEF_BOUNDS;
  const px = (lng: number, lat: number): [number, number] => [
    ((lng - minLng) / (maxLng - minLng)) * size,
    ((maxLat - lat) / (maxLat - minLat)) * size,
  ];
  ctx.lineCap = 'round';
  // Faint secondary road mesh from noise-jittered links between nearby cities.
  const drawRoad = (a: number[], b: number[], width: number, alpha: number) => {
    const [x0, y0] = px(a[0], a[1]);
    const [x1, y1] = px(b[0], b[1]);
    const mx = (x0 + x1) / 2 + (hash2(x0, y1) - 0.5) * Math.hypot(x1 - x0, y1 - y0) * 0.18;
    const my = (y0 + y1) / 2 + (hash2(y0, x1) - 0.5) * Math.hypot(x1 - x0, y1 - y0) * 0.18;
    ctx.strokeStyle = `rgba(255, 196, 92, ${alpha})`;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.quadraticCurveTo(mx, my, x1, y1);
    ctx.stroke();
  };
  for (let i = 0; i < LIGHT_CITIES.length; i++) {
    for (let j = i + 1; j < LIGHT_CITIES.length; j++) {
      const d = Math.hypot(LIGHT_CITIES[i][0] - LIGHT_CITIES[j][0], LIGHT_CITIES[i][1] - LIGHT_CITIES[j][1]);
      if (d < 4.2) drawRoad(LIGHT_CITIES[i], LIGHT_CITIES[j], Math.max(0.5, size / 2200), 0.16);
    }
  }
  for (const [a, b] of LIGHT_ROADS) {
    if (LIGHT_CITIES[a] && LIGHT_CITIES[b]) drawRoad(LIGHT_CITIES[a], LIGHT_CITIES[b], Math.max(0.8, size / 1000), 0.62);
  }
  // Scattered town lights, denser in the plains and near cities.
  for (let t = 0; t < 6000; t++) {
    const lng = minLng + hash2(t, 1.7) * (maxLng - minLng);
    const lat = minLat + hash2(3.1, t) * (maxLat - minLat);
    const near = LIGHT_CITIES.reduce((m, c) => Math.max(m, gauss(Math.hypot(c[0] - lng, c[1] - lat), 1.6) * c[2]), 0);
    if (hash2(t, t * 0.37) > 0.25 + near * 0.7 || elevationAt(lng, lat) > 1.0) continue;
    const [x, y] = px(lng, lat);
    ctx.fillStyle = `rgba(255, 210, 130, ${0.25 + near * 0.6})`;
    ctx.fillRect(x, y, Math.max(1, size / 900), Math.max(1, size / 900));
  }
  // City glows.
  for (const [lng, lat, w] of LIGHT_CITIES) {
    const [x, y] = px(lng, lat);
    const r = (size / 80) * (0.6 + w);
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, 'rgba(255, 236, 190, 1)');
    g.addColorStop(0.25, 'rgba(255, 196, 100, 0.75)');
    g.addColorStop(1, 'rgba(255, 160, 60, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  applyReliefUv(tex);
  cachedLightsTexture = tex;
  return tex;
}

/** ExtrudeGeometry caps carry shape-space UVs; map that space onto the lng/lat texture window. */
function applyReliefUv(tex: THREE.Texture) {
  const { minLng, maxLng, minLat, maxLat } = RELIEF_BOUNDS;
  const cosLat = Math.cos((INDIA_CENTER_LAT * Math.PI) / 180);
  const sx0 = (minLng - INDIA_CENTER_LNG) * TERRAIN_SCALE_X * cosLat;
  const sx1 = (maxLng - INDIA_CENTER_LNG) * TERRAIN_SCALE_X * cosLat;
  const sy0 = (minLat - INDIA_CENTER_LAT) * TERRAIN_SCALE_Z;
  const sy1 = (maxLat - INDIA_CENTER_LAT) * TERRAIN_SCALE_Z;
  tex.repeat.set(1 / (sx1 - sx0), 1 / (sy1 - sy0));
  tex.offset.set(-sx0 / (sx1 - sx0), -sy0 / (sy1 - sy0));
}

/** Builds the night-mode extruded South Asia terrain: shaded relief top, glowing layered rim. */
function buildRaisedIndiaTerrainGroup(compact: boolean): THREE.Group {
  const group = new THREE.Group();

  const seaGeo = new THREE.PlaneGeometry(120, 110);
  const seaMat = new THREE.MeshStandardMaterial({ color: 0x1b2533, roughness: 0.6, metalness: 0.15 });
  const seaMesh = new THREE.Mesh(seaGeo, seaMat);
  seaMesh.rotation.x = -Math.PI / 2;
  seaMesh.position.y = -0.04;
  group.add(seaMesh);

  const gridPts: THREE.Vector3[] = [];
  for (let lng = 52; lng <= 110; lng += 2) {
    gridPts.push(latLngToTerrain3D(-4, lng, 0.0), latLngToTerrain3D(46, lng, 0.0));
  }
  for (let lat = -4; lat <= 46; lat += 2) {
    gridPts.push(latLngToTerrain3D(lat, 52, 0.0), latLngToTerrain3D(lat, 110, 0.0));
  }
  group.add(
    new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints(gridPts),
      new THREE.LineBasicMaterial({ color: 0x2a3646, transparent: true, opacity: 0.0 })
    )
  );

  const relief = getIndiaReliefTexture(compact ? 512 : 1024);
  const indiaTopMat = new THREE.MeshStandardMaterial({
    map: relief,
    emissiveMap: getIndiaLightsTexture(compact ? 1024 : 2048),
    emissive: 0xffffff,
    emissiveIntensity: 1.25,
    roughness: 0.88,
    metalness: 0.04,
  });
  const indiaSideMat = new THREE.MeshStandardMaterial({ color: 0x5a4e40, roughness: 0.92, metalness: 0.02 });
  const neighborTopMat = new THREE.MeshStandardMaterial({
    map: relief,
    color: 0x6c6f74,
    roughness: 0.95,
    metalness: 0.0,
  });
  const neighborSideMat = new THREE.MeshStandardMaterial({ color: 0x2e3238, roughness: 0.9, metalness: 0.0 });

  const cosLat = Math.cos((INDIA_CENTER_LAT * Math.PI) / 180);
  const features = (southAsia50m as unknown as { features: GeoFeature[] }).features;

  const ringToShape = (ring: number[][]): THREE.Shape | null => {
    if (ring.length < 3) return null;
    const shape = new THREE.Shape();
    for (let i = 0; i < ring.length; i++) {
      const [lng, lat] = ring[i];
      const sx = (lng - INDIA_CENTER_LNG) * TERRAIN_SCALE_X * cosLat;
      const sy = (lat - INDIA_CENTER_LAT) * TERRAIN_SCALE_Z;
      if (i === 0) shape.moveTo(sx, sy);
      else shape.lineTo(sx, sy);
    }
    shape.closePath();
    return shape;
  };

  const rimMat = (opacity: number, color = 0x38e1ff) =>
    new THREE.LineBasicMaterial({ color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false });

  for (const feat of features) {
    const isIndia = String(feat.id) === '356' || feat.properties?.name === 'India';
    const polys: GeoPolygonCoords[] =
      feat.geometry.type === 'Polygon'
        ? [feat.geometry.coordinates as GeoPolygonCoords]
        : (feat.geometry.coordinates as GeoPolygonCoords[]);

    const depth = isIndia ? 0.68 : 0.22;
    for (const poly of polys) {
      const outer = ringToShape(poly[0]);
      if (!outer) continue;
      const extrudeGeo = new THREE.ExtrudeGeometry(outer, {
        depth,
        bevelEnabled: true,
        bevelThickness: isIndia ? 0.06 : 0.02,
        bevelSize: isIndia ? 0.05 : 0.02,
        bevelSegments: 2,
        curveSegments: 4,
      });
      extrudeGeo.rotateX(-Math.PI / 2);
      group.add(new THREE.Mesh(extrudeGeo, isIndia ? [indiaTopMat, indiaSideMat] : [neighborTopMat, neighborSideMat]));

      if (isIndia) {
        // Layered neon rim: crisp top edge, two echoes down the wall and a wide floor halo.
        const layers: Array<[number, number, number]> = [[0.79, 0.35, 0xffd9a0]];
        for (const [y, op, col] of layers) {
          const pts = poly[0].map(([lng, lat]) => latLngToTerrain3D(lat, lng, y));
          group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), rimMat(op, col)));
        }
      } else {
        const pts = poly[0].map(([lng, lat]) => latLngToTerrain3D(lat, lng, 0.27));
        group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), rimMat(0.12, 0x8a8f96)));
      }
    }
  }

  // Soft cyan floor glow under the subcontinent.
  const glowCanvas = document.createElement('canvas');
  glowCanvas.width = glowCanvas.height = 256;
  const gctx = glowCanvas.getContext('2d')!;
  const rg = gctx.createRadialGradient(128, 128, 10, 128, 128, 128);
  rg.addColorStop(0, 'rgba(120, 140, 170, 0.16)');
  rg.addColorStop(0.55, 'rgba(60, 80, 110, 0.06)');
  rg.addColorStop(1, 'rgba(0, 0, 0, 0)');
  gctx.fillStyle = rg;
  gctx.fillRect(0, 0, 256, 256);
  const glowTex = new THREE.CanvasTexture(glowCanvas);
  const glow = new THREE.Mesh(
    new THREE.PlaneGeometry(46, 46),
    new THREE.MeshBasicMaterial({ map: glowTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
  );
  glow.rotation.x = -Math.PI / 2;
  glow.position.set(0, -0.02, 0.5);
  group.add(glow);

  return group;
}

/** Builds the 3D Interactive Earth Globe group with raised spherical coastlines & rim glow. */
function buildGlobe3DGroup(): THREE.Group {
  const group = new THREE.Group();

  const globeGeo = new THREE.SphereGeometry(GLOBE_RADIUS, 72, 72);
  const globeMat = new THREE.MeshStandardMaterial({
    map: getLightBankingGlobeTexture(),
    roughness: 0.7,
    metalness: 0.1,
    emissive: 0x041224,
    emissiveIntensity: 0.5,
  });
  const globeMesh = new THREE.Mesh(globeGeo, globeMat);
  group.add(globeMesh);

  // Subtle translucent atmospheric rim halo
  const haloGeo = new THREE.SphereGeometry(GLOBE_RADIUS * 1.045, 48, 48);
  const haloMat = new THREE.MeshBasicMaterial({
    color: 0x38e1ff,
    transparent: true,
    opacity: 0.12,
    side: THREE.BackSide,
  });
  group.add(new THREE.Mesh(haloGeo, haloMat));

  // Raised 3D spherical India border highlight ring at R + 0.06
  const indiaFeatures = (southAsia50m as unknown as { features: GeoFeature[] }).features.filter(
    (f) => String(f.id) === '356'
  );
  for (const feat of indiaFeatures) {
    const polys: GeoPolygonCoords[] =
      feat.geometry.type === 'Polygon'
        ? [feat.geometry.coordinates as GeoPolygonCoords]
        : (feat.geometry.coordinates as GeoPolygonCoords[]);
    for (const poly of polys) {
      if (poly[0].length < 8) continue;
      const pts = poly[0].map(([lng, lat]) => latLngToGlobe3D(lat, lng, GLOBE_RADIUS + 0.06));
      const lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
      group.add(
        new THREE.Line(
          lineGeo,
          new THREE.LineBasicMaterial({ color: 0x7af3ff, transparent: true, opacity: 0.95 })
        )
      );
    }
  }

  return group;
}

export function MultiBankMap({
  snapshot,
  selectedHotspotId,
  selectedCaseId,
  bankScope,
  onSelectBankScope,
  onSelectHotspot,
}: MultiBankMapProps) {
  const [viewMode, setViewMode] = useState<Map3DViewMode>('india');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [hoveredHotspot, setHoveredHotspot] = useState<{
    hotspot: RiskHotspotRecord;
    x: number;
    y: number;
  } | null>(null);
  const [overlayPins, setOverlayPins] = useState<ProjectedOverlayPin[]>([]);
  const [boundaryPin, setBoundaryPin] = useState<ProjectedBoundaryPin | null>(null);
  const [webglReady, setWebglReady] = useState(true);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const targetGoalRef = useRef<{ pos: THREE.Vector3; lookAt: THREE.Vector3 } | null>(null);
  // Width / height of the stage; portrait (phone) stages pull the camera back so India stays whole.
  const aspectRef = useRef(1.6);
  const userMovedRef = useRef(false);
  const hotspotsRef = useRef<RiskHotspotRecord[]>(snapshot.riskHotspots);
  hotspotsRef.current = snapshot.riskHotspots;

  const isP1 = snapshot.scenarioTier === 'P1';
  const hasBoundaryArc = useMemo(
    () => snapshot.riskSignalArcs.some((a) => a.toLabel.includes('UNKNOWN BOUNDARY')),
    [snapshot.riskSignalArcs]
  );

  // Close Fullscreen modal cleanly on Escape
  useEffect(() => {
    if (!isFullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setIsFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFullscreen]);

  // Compute ideal 3D camera target & position for current viewMode + bankScope
  const computeCameraPreset = useCallback(
    (mode: Map3DViewMode, scope: BankScope) => {
      if (mode === 'global') {
        const focusHub =
          scope !== 'ALL_AUTHORIZED'
            ? snapshot.connectedBanks.find((b) => b.id === scope)?.syntheticCoords ?? {
                lat: 17.5,
                lng: 78.5,
              }
            : { lat: 18.0, lng: 79.0 };
        const dir = latLngToGlobe3D(focusHub.lat, focusHub.lng, 1).normalize();
        const dist = scope !== 'ALL_AUTHORIZED' ? 23.5 : 27.5;
        return {
          pos: dir.clone().multiplyScalar(dist),
          lookAt: new THREE.Vector3(0, 0, 0),
        };
      }

      if (scope !== 'ALL_AUTHORIZED') {
        const bank = snapshot.connectedBanks.find((b) => b.id === scope);
        if (bank) {
          const pt = latLngToTerrain3D(bank.syntheticCoords.lat, bank.syntheticCoords.lng, 0.5);
          return {
            pos: new THREE.Vector3(pt.x + 1.2, 13.5, pt.z + 12.5),
            lookAt: pt,
          };
        }
      }

      if (mode === 'banks') {
        const center = latLngToTerrain3D(15.2, 77.6, 0.4);
        return {
          pos: new THREE.Vector3(center.x + 0.8, 15.8, center.z + 14.5),
          lookAt: center,
        };
      }

      // Default 3D Raised India perspective, pulled back on narrow stages.
      const lookAt = new THREE.Vector3(0.4, 0.3, 1.4);
      const fit = aspectRef.current < 1.5 ? Math.pow(1.5 / Math.max(0.45, aspectRef.current), 0.9) : 1;
      return {
        pos: lookAt.clone().add(new THREE.Vector3(0.4, 25.2, 21.4).multiplyScalar(fit)),
        lookAt,
      };
    },
    [snapshot.connectedBanks]
  );

  // Trigger smooth camera flight whenever viewMode, bankScope, or selectedCaseId changes
  useEffect(() => {
    targetGoalRef.current = computeCameraPreset(viewMode, bankScope);
  }, [viewMode, bankScope, computeCameraPreset]);

  const handleZoomStep = (factor: number) => {
    const cam = cameraRef.current;
    const ctrls = controlsRef.current;
    if (!cam || !ctrls) return;
    targetGoalRef.current = null;
    const offset = cam.position.clone().sub(ctrls.target);
    const nextLen = Math.max(ctrls.minDistance, Math.min(ctrls.maxDistance, offset.length() * factor));
    offset.setLength(nextLen);
    cam.position.copy(ctrls.target).add(offset);
    ctrls.update();
  };

  const handleResetView = () => {
    setHoveredHotspot(null);
    targetGoalRef.current = computeCameraPreset(viewMode, bankScope);
  };

  // Main Three.js WebGL 3D Scene Lifecycle
  useEffect(() => {
    const container = stageRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
      });
    } catch {
      setWebglReady(false);
      return;
    }

    setWebglReady(true);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.display = 'block';
    container.innerHTML = '';
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x121821);
    if (viewMode !== 'global') scene.fog = new THREE.Fog(0x121821, 40, 82);
    const compact = container.clientWidth < 640;
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    const w = Math.max(300, container.clientWidth);
    const h = Math.max(260, container.clientHeight);
    renderer.setSize(w, h, false);
    aspectRef.current = w / h;

    const camera = new THREE.PerspectiveCamera(40, w / h, 0.5, 220);
    const initialPreset = computeCameraPreset(viewMode, bankScope);
    camera.position.copy(initialPreset.pos);
    // The goal set before the stage was measured assumed a default aspect; replace it.
    if (!userMovedRef.current) targetGoalRef.current = initialPreset;
    cameraRef.current = camera;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(initialPreset.lookAt);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.rotateSpeed = 0.72;
    controls.zoomSpeed = 0.9;
    controls.panSpeed = 0.75;
    if (viewMode === 'global') {
      controls.enablePan = false;
      controls.minDistance = 15.5;
      controls.maxDistance = 42;
      controls.maxPolarAngle = Math.PI * 0.92;
      controls.minPolarAngle = Math.PI * 0.08;
    } else {
      controls.enablePan = true;
      controls.minDistance = 8.5;
      controls.maxDistance = 48;
      controls.maxPolarAngle = Math.PI * 0.44;
      controls.minPolarAngle = Math.PI * 0.1;
    }
    controls.update();
    controlsRef.current = controls;

    // Cancel automatic flight if user manually drags or scrolls the 3D scene
    const cancelAutoFlight = () => {
      targetGoalRef.current = null;
      userMovedRef.current = true;
    };
    controls.addEventListener('start', cancelAutoFlight);

    // Night command-room lighting: cool sky fill, low north-west key for relief, cyan rim.
    scene.add(new THREE.HemisphereLight(0xc9d6e6, 0x1a1410, 0.55));
    const dirLight = new THREE.DirectionalLight(0xfff1dc, 1.9);
    dirLight.position.set(-20, 26, -14);
    scene.add(dirLight);
    const rimLight = new THREE.DirectionalLight(0x8fa6c2, 0.35);
    rimLight.position.set(22, 10, 24);
    scene.add(rimLight);

    // Bloom makes the rim, arcs and beacons glow; lighter settings on small screens.
    const composer = new EffectComposer(renderer);
    composer.setPixelRatio(Math.min(window.devicePixelRatio || 1, compact ? 1.25 : 2));
    composer.setSize(w, h);
    composer.addPass(new RenderPass(scene, camera));
    const bloom = new UnrealBloomPass(new THREE.Vector2(w, h), compact ? 0.55 : 0.7, 0.5, 0.72);
    composer.addPass(bloom);
    composer.addPass(new OutputPass());

    // Add 3D Geographic Base (Globe vs Raised 3D Extruded Terrain)
    const baseGroup =
      viewMode === 'global' ? buildGlobe3DGroup() : buildRaisedIndiaTerrainGroup(compact);
    scene.add(baseGroup);

    // Build 3D Hotspots, Institution Beacons, Shockwave Rings & Animated Signal Arcs
    const dynamicGroup = new THREE.Group();
    scene.add(dynamicGroup);

    const pulseRings: Array<{ mesh: THREE.Mesh; phase: number; baseColor: number }> = [];
    const signalTravelers: Array<{
      mesh: THREE.Mesh;
      curve: THREE.Curve<THREE.Vector3>;
      speed: number;
      offset: number;
    }> = [];
    const pickableMeshes: Array<{ mesh: THREE.Object3D; hotspot: RiskHotspotRecord }> = [];

    const to3DPos = (lat: number, lng: number, lift = 0): THREE.Vector3 => {
      if (viewMode === 'global') {
        return latLngToGlobe3D(lat, lng, GLOBE_RADIUS + 0.1 + lift * 0.65);
      }
      return latLngToTerrain3D(lat, lng, 0.78 + lift);
    };

    const upQuatAt = (lat: number, lng: number): THREE.Quaternion => {
      if (viewMode === 'global') {
        const normal = latLngToGlobe3D(lat, lng, 1).normalize();
        return new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), normal);
      }
      return new THREE.Quaternion();
    };

    // 1. Render 3D Institution Beacons & Risk Hotspot Columns
    for (const hs of snapshot.riskHotspots) {
      const color = severityHex(hs.severity);
      const isSelected =
        hs.id === selectedHotspotId ||
        (selectedCaseId && hs.relatedCaseId === selectedCaseId);

      const anchor = to3DPos(hs.coords.lat, hs.coords.lng, 0);
      const markerGroup = new THREE.Group();
      markerGroup.position.copy(anchor);
      markerGroup.quaternion.copy(upQuatAt(hs.coords.lat, hs.coords.lng));

      if (hs.isInstitutionHub) {
        // Hexagonal architectural plinth
        const plinthGeo = new THREE.CylinderGeometry(0.46, 0.56, 0.22, 6);
        plinthGeo.translate(0, 0.11, 0);
        const plinthMesh = new THREE.Mesh(
          plinthGeo,
          new THREE.MeshStandardMaterial({ color: 0x0f2338, roughness: 0.35, metalness: 0.6, emissive: 0x0a3a55, emissiveIntensity: 0.5 })
        );
        markerGroup.add(plinthMesh);

        // Healthy green institution status collar
        const collarGeo = new THREE.RingGeometry(0.54, 0.72, 24);
        collarGeo.rotateX(-Math.PI / 2);
        collarGeo.translate(0, 0.04, 0);
        const collarMesh = new THREE.Mesh(
          collarGeo,
          new THREE.MeshBasicMaterial({
            color: isSelected ? 0x7af3ff : 0x34d399,
            side: THREE.DoubleSide,
          })
        );
        markerGroup.add(collarMesh);

        // Vertical 3D beacon column
        const height = hs.activeAlertCount > 0 ? 1.85 : 1.25;
        const pillarGeo = new THREE.CylinderGeometry(0.14, 0.2, height, 16);
        pillarGeo.translate(0, height / 2 + 0.15, 0);
        const pillarMesh = new THREE.Mesh(
          pillarGeo,
          new THREE.MeshStandardMaterial({
            color: hs.activeAlertCount > 0 ? color : 0x38e1ff,
            emissive: hs.activeAlertCount > 0 ? color : 0x38e1ff,
            emissiveIntensity: isSelected ? 1.6 : 1.1,
            roughness: 0.25,
          })
        );
        markerGroup.add(pillarMesh);

        const crownGeo = new THREE.SphereGeometry(0.24, 16, 16);
        crownGeo.translate(0, height + 0.24, 0);
        const crownMesh = new THREE.Mesh(
          crownGeo,
          new THREE.MeshBasicMaterial({ color: hs.activeAlertCount > 0 ? color : 0x6ee7b7 })
        );
        markerGroup.add(crownMesh);

        // Invisible generous raycast hit cylinder
        const hitGeo = new THREE.CylinderGeometry(0.95, 0.95, height + 0.8, 12);
        hitGeo.translate(0, (height + 0.8) / 2, 0);
        const hitMesh = new THREE.Mesh(
          hitGeo,
          new THREE.MeshBasicMaterial({ visible: false })
        );
        markerGroup.add(hitMesh);
        pickableMeshes.push({ mesh: hitMesh, hotspot: hs });
      } else {
        // Dedicated Geographic Risk Hotspot Beacon (e.g. Noida Untrusted Session Origin)
        const spikeH = 1.55;
        const coneGeo = new THREE.ConeGeometry(0.26, spikeH, 16);
        coneGeo.translate(0, spikeH / 2 + 0.08, 0);
        const coneMesh = new THREE.Mesh(
          coneGeo,
          new THREE.MeshStandardMaterial({
            color,
            emissive: color,
            emissiveIntensity: 1.2,
            roughness: 0.3,
          })
        );
        markerGroup.add(coneMesh);

        const hitGeo = new THREE.CylinderGeometry(0.9, 0.9, 2.0, 12);
        hitGeo.translate(0, 1.0, 0);
        const hitMesh = new THREE.Mesh(
          hitGeo,
          new THREE.MeshBasicMaterial({ visible: false })
        );
        markerGroup.add(hitMesh);
        pickableMeshes.push({ mesh: hitMesh, hotspot: hs });
      }

      // Expanding 3D risk shockwave ring for hotspots with active alerts or elevated risk
      if (hs.severity !== 'NORMAL' || isSelected) {
        const ringGeo = new THREE.RingGeometry(0.55, 0.78, 32);
        ringGeo.rotateX(-Math.PI / 2);
        ringGeo.translate(0, 0.06, 0);
        const ringMat = new THREE.MeshBasicMaterial({
          color,
          transparent: true,
          opacity: 0.75,
          side: THREE.DoubleSide,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        });
        const ringMesh = new THREE.Mesh(ringGeo, ringMat);
        markerGroup.add(ringMesh);
        pulseRings.push({
          mesh: ringMesh,
          phase: pulseRings.length * 0.45,
          baseColor: color,
        });
      }

      if (viewMode === 'global') {
        markerGroup.scale.setScalar(0.46);
      }

      dynamicGroup.add(markerGroup);
    }

    // Unknown External Boundary 3D Pylon (when boundary arc present)
    if (hasBoundaryArc) {
      const bPos =
        viewMode === 'global'
          ? latLngToGlobe3D(UNKNOWN_BOUNDARY_COORDS.lat, UNKNOWN_BOUNDARY_COORDS.lng, GLOBE_RADIUS + 0.08)
          : latLngToTerrain3D(UNKNOWN_BOUNDARY_COORDS.lat, UNKNOWN_BOUNDARY_COORDS.lng, 0.08);
      const bGroup = new THREE.Group();
      bGroup.position.copy(bPos);
      bGroup.quaternion.copy(upQuatAt(UNKNOWN_BOUNDARY_COORDS.lat, UNKNOWN_BOUNDARY_COORDS.lng));
      if (viewMode === 'global') {
        bGroup.scale.setScalar(0.5);
      }

      const ringGeo = new THREE.RingGeometry(0.45, 0.65, 20);
      ringGeo.rotateX(-Math.PI / 2);
      ringGeo.translate(0, 0.04, 0);
      bGroup.add(
        new THREE.Mesh(
          ringGeo,
          new THREE.MeshBasicMaterial({ color: 0x94a3b8, side: THREE.DoubleSide })
        )
      );

      const postGeo = new THREE.CylinderGeometry(0.1, 0.1, 1.0, 8);
      postGeo.translate(0, 0.5, 0);
      bGroup.add(
        new THREE.Mesh(postGeo, new THREE.MeshStandardMaterial({ color: 0x94a3b8, emissive: 0x334155 }))
      );
      dynamicGroup.add(bGroup);
    }

    // 2. Render Smooth 3D Arched Signal Paths & Animated Pulses
    const arcHex = (sev: RiskSignalArc['severity']): number => {
      if (sev === 'HIGH_RISK') return 0xff3b4e;
      if (sev === 'REVIEW') return 0xfbbf24;
      if (sev === 'INFERRED') return 0xa78bfa;
      if (sev === 'BOUNDARY') return 0x94a3b8;
      return 0x38e1ff;
    };

    snapshot.riskSignalArcs.forEach((arc, idx) => {
      const isDestBoundary = arc.toLabel.includes('UNKNOWN BOUNDARY');
      const start = to3DPos(arc.fromCoords.lat, arc.fromCoords.lng, 0.35);
      const end =
        isDestBoundary && viewMode !== 'global'
          ? latLngToTerrain3D(arc.toCoords.lat, arc.toCoords.lng, 0.35)
          : to3DPos(arc.toCoords.lat, arc.toCoords.lng, 0.35);

      const dist = start.distanceTo(end);
      let curve: THREE.Curve<THREE.Vector3>;

      if (viewMode === 'global') {
        const mid = start.clone().add(end).multiplyScalar(0.5);
        const arcLift = GLOBE_RADIUS + 1.2 + Math.min(3.5, dist * 0.28);
        mid.normalize().multiplyScalar(arcLift);
        curve = new THREE.QuadraticBezierCurve3(start, mid, end);
      } else {
        const mid = start.clone().add(end).multiplyScalar(0.5);
        mid.y += Math.max(1.8, Math.min(5.2, dist * 0.32));
        // Slight lateral offset so parallel interbank arcs never collide
        mid.x += idx % 2 === 0 ? 0.35 : -0.35;
        curve = new THREE.QuadraticBezierCurve3(start, mid, end);
      }

      const color = arcHex(arc.severity);
      const isHighlighted =
        Boolean(selectedCaseId && arc.relatedCaseId === selectedCaseId);

      if (arc.severity === 'INFERRED' || arc.severity === 'BOUNDARY') {
        const pts = curve.getPoints(44);
        const lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
        const dashedMat = new THREE.LineDashedMaterial({
          color,
          dashSize: 0.45,
          gapSize: 0.3,
          transparent: true,
          opacity: 0.9,
          blending: THREE.AdditiveBlending,
        });
        const line = new THREE.Line(lineGeo, dashedMat);
        line.computeLineDistances();
        dynamicGroup.add(line);
      } else {
        const tubeGeo = new THREE.TubeGeometry(
          curve,
          44,
          isHighlighted ? 0.085 : 0.055,
          8,
          false
        );
        const tubeMat = new THREE.MeshBasicMaterial({
          color,
          transparent: true,
          opacity: 0.95,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        });
        dynamicGroup.add(new THREE.Mesh(tubeGeo, tubeMat));
        // Wide faint sheath so each corridor reads as a beam of light.
        const sheathGeo = new THREE.TubeGeometry(curve, 44, isHighlighted ? 0.26 : 0.18, 8, false);
        dynamicGroup.add(
          new THREE.Mesh(
            sheathGeo,
            new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.12, blending: THREE.AdditiveBlending, depthWrite: false })
          )
        );

        // Smooth animated signal pulse orb along verified & risk-signal trajectories
        const orbGeo = new THREE.SphereGeometry(isHighlighted ? 0.17 : 0.13, 12, 12);
        const orbMat = new THREE.MeshBasicMaterial({ color });
        const orb = new THREE.Mesh(orbGeo, orbMat);
        dynamicGroup.add(orb);
        signalTravelers.push({
          mesh: orb,
          curve,
          speed: arc.severity === 'HIGH_RISK' ? 0.38 : 0.24,
          offset: (idx * 0.31) % 1,
        });
      }
    });

    // Raycaster for 3D mesh hover & click
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let downX = 0;
    let downY = 0;

    const onPointerDown = (ev: PointerEvent) => {
      downX = ev.clientX;
      downY = ev.clientY;
    };

    const onPointerMove = (ev: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(
        pickableMeshes.map((p) => p.mesh),
        false
      );
      if (hits.length > 0) {
        const match = pickableMeshes.find((p) => p.mesh === hits[0].object);
        if (match) {
          renderer.domElement.style.cursor = 'pointer';
          setHoveredHotspot({
            hotspot: match.hotspot,
            x: ev.clientX - rect.left,
            y: ev.clientY - rect.top,
          });
          return;
        }
      }
      renderer.domElement.style.cursor = 'grab';
    };

    const onPointerUp = (ev: PointerEvent) => {
      if (Math.hypot(ev.clientX - downX, ev.clientY - downY) > 6) return;
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(
        pickableMeshes.map((p) => p.mesh),
        false
      );
      if (hits.length > 0) {
        const match = pickableMeshes.find((p) => p.mesh === hits[0].object);
        if (match) {
          onSelectHotspot(match.hotspot);
        }
      }
    };

    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('pointerup', onPointerUp);

    const resizeObserver = new ResizeObserver(() => {
      const nw = Math.max(280, container.clientWidth);
      const nh = Math.max(240, container.clientHeight);
      camera.aspect = nw / nh;
      camera.updateProjectionMatrix();
      renderer.setSize(nw, nh, false);
      composer.setSize(nw, nh);
      const prevAspect = aspectRef.current;
      aspectRef.current = nw / nh;
      if (!userMovedRef.current && Math.abs(prevAspect - aspectRef.current) > 0.05) {
        targetGoalRef.current = computeCameraPreset(viewMode, bankScope);
      }
    });
    resizeObserver.observe(container);

    let rafId = 0;
    const clock = new THREE.Clock();
    let frameCounter = 0;

    const animate = () => {
      const elapsed = reducedMotion ? 0.35 : clock.getElapsedTime();

      // Smooth damped camera flight toward preset goal
      if (targetGoalRef.current) {
        camera.position.lerp(targetGoalRef.current.pos, 0.08);
        controls.target.lerp(targetGoalRef.current.lookAt, 0.08);
        if (
          camera.position.distanceTo(targetGoalRef.current.pos) < 0.08 &&
          controls.target.distanceTo(targetGoalRef.current.lookAt) < 0.08
        ) {
          targetGoalRef.current = null;
        }
      }

      controls.update();

      // Animate 3D risk shockwave rings
      for (const ring of pulseRings) {
        const t = (elapsed * 0.75 + ring.phase) % 1;
        const scale = 1 + t * 1.65;
        ring.mesh.scale.set(scale, 1, scale);
        (ring.mesh.material as THREE.MeshBasicMaterial).opacity = (1 - t) * 0.72;
      }

      // Animate smooth signal orbs along verified & risk trajectories
      for (const sig of signalTravelers) {
        const t = (elapsed * sig.speed + sig.offset) % 1;
        const pt = sig.curve.getPointAt(t);
        sig.mesh.position.copy(pt);
      }

      composer.render();

      // Update projected 2D HTML callout coordinates cleanly (including frame 1 immediately)
      frameCounter += 1;
      if (frameCounter === 1 || frameCounter % 2 === 0) {
        const cw = renderer.domElement.clientWidth;
        const ch = renderer.domElement.clientHeight;
        const camDir = camera.position.clone().normalize();

        const nextPins: ProjectedOverlayPin[] = snapshot.riskHotspots.map((hs) => {
          const worldPt =
            viewMode === 'global'
              ? latLngToGlobe3D(hs.coords.lat, hs.coords.lng, GLOBE_RADIUS + 0.52)
              : latLngToTerrain3D(
                  hs.coords.lat,
                  hs.coords.lng,
                  hs.isInstitutionHub ? 2.15 : 1.85
                );
          let frontVisible = true;
          if (viewMode === 'global') {
            const surfNormal = worldPt.clone().normalize();
            frontVisible = surfNormal.dot(camDir) > 0.12;
          }
          const ndc = worldPt.clone().project(camera);
          const inFrustum = ndc.z <= 1 && Math.abs(ndc.x) <= 1.05 && Math.abs(ndc.y) <= 1.05;
          return {
            hotspot: hs,
            x: ((ndc.x + 1) * 0.5) * cw,
            y: ((-ndc.y + 1) * 0.5) * ch,
            visible: frontVisible && inFrustum,
          };
        });
        setOverlayPins(nextPins);

        if (hasBoundaryArc) {
          const bWorld =
            viewMode === 'global'
              ? latLngToGlobe3D(UNKNOWN_BOUNDARY_COORDS.lat, UNKNOWN_BOUNDARY_COORDS.lng, GLOBE_RADIUS + 0.7)
              : latLngToTerrain3D(UNKNOWN_BOUNDARY_COORDS.lat, UNKNOWN_BOUNDARY_COORDS.lng, 1.25);
          const frontOk =
            viewMode !== 'global' || bWorld.clone().normalize().dot(camDir) > 0.12;
          const ndc = bWorld.clone().project(camera);
          setBoundaryPin({
            x: ((ndc.x + 1) * 0.5) * cw,
            y: ((-ndc.y + 1) * 0.5) * ch,
            visible: frontOk && ndc.z <= 1,
          });
        } else {
          setBoundaryPin(null);
        }
      }

      rafId = requestAnimationFrame(animate);
    };

    rafId = requestAnimationFrame(animate);

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      controls.removeEventListener('start', cancelAutoFlight);
      controls.dispose();
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      composer.dispose();
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        mesh.geometry?.dispose?.();
        const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
        else mat?.dispose?.();
      });
      renderer.dispose();
    };
  }, [
    viewMode,
    isFullscreen,
    snapshot.riskHotspots,
    snapshot.riskSignalArcs,
    selectedHotspotId,
    selectedCaseId,
    hasBoundaryArc,
    bankScope,
    computeCameraPreset,
    onSelectHotspot,
  ]);

  const mapCardContent = (
    <section
      aria-label="Interactive 3D Geospatial Risk Map"
      className={`vyze-card flex flex-col overflow-hidden bg-[#040B17] border-[#12304A] ${
        isFullscreen ? 'fixed inset-3 z-50 shadow-2xl' : 'h-full min-h-0'
      }`}
    >
      {/* Top Map Control Bar */}
      <div className="px-3.5 py-2.5 border-b border-[#12304A] flex flex-wrap items-center justify-between gap-2 bg-[#06101F] shrink-0">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <h2 className="text-[14.5px] font-semibold text-[#E6F6FF] leading-tight whitespace-nowrap">
            3D Geospatial Risk Command Map
          </h2>
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#0A1A2E] border border-[#1B3A5C] text-[10.5px] font-medium text-[#8FB3D1] whitespace-nowrap">
            <Compass className="w-3 h-3 text-[#7AF3FF]" aria-hidden="true" />
            Synthetic Locations · 3D WebGL
          </span>
          <span className="hidden sm:inline font-mono text-[10.5px] text-[#6EE7B7] bg-[#34D399]/10 border border-[#34D399]/30 px-2 py-0.5 rounded-full whitespace-nowrap">
            {snapshot.clocks.detectionMs} ms risk clock
          </span>
        </div>

        {/* Map Controls: India / Global / Banks + Bank Isolation + Zoom / Reset / Fullscreen */}
        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
          {/* Bank Scope Isolation Quick Filter (synced with backend bankScope!) */}
          {snapshot.authorizedBanks.length > 1 && (
            <div
              role="group"
              aria-label="Map bank isolation selector"
              className="hidden md:flex items-center p-0.5 bg-[#0A1A2E] border border-[#1B3A5C] rounded-lg"
            >
              <button
                type="button"
                onClick={() => onSelectBankScope('ALL_AUTHORIZED')}
                className={`px-2 py-0.5 text-[11px] font-medium rounded-md transition-colors ${
                  bankScope === 'ALL_AUTHORIZED'
                    ? 'bg-[#12385A] text-[#7AF3FF] font-semibold'
                    : 'text-[#8FB3D1] hover:text-white'
                }`}
              >
                All ({snapshot.authorizedBanks.length})
              </button>
              {snapshot.authorizedBanks.map((tid) => {
                const short =
                  tid === 'tenant-velora-demo'
                    ? 'Vaigai'
                    : tid === 'tenant-northstar-demo'
                      ? 'Konkan'
                      : 'Nandi';
                return (
                  <button
                    key={tid}
                    type="button"
                    onClick={() => onSelectBankScope(tid)}
                    className={`px-2 py-0.5 text-[11px] font-medium rounded-md transition-colors ${
                      bankScope === tid
                        ? 'bg-[#12385A] text-[#7AF3FF] font-semibold'
                        : 'text-[#8FB3D1] hover:text-white'
                    }`}
                  >
                    {short}
                  </button>
                );
              })}
            </div>
          )}

          {/* 3D View Mode Switcher: India | Global | Banks */}
          <div
            role="group"
            aria-label="3D Map mode selector"
            className="flex items-center p-0.5 bg-[#0A1A2E] border border-[#1B3A5C] rounded-lg"
          >
            {(
              [
                ['india', 'India'],
                ['banks', 'Banks'],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                data-testid={`map-mode-${mode}`}
                onClick={() => setViewMode(mode)}
                className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors whitespace-nowrap ${
                  viewMode === mode
                    ? 'bg-[#0EA5C6] text-[#021018] font-semibold'
                    : 'text-[#8FB3D1] hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Zoom In / Zoom Out / Reset / Fullscreen */}
          <div className="flex items-center bg-[#0A1A2E] border border-[#1B3A5C] rounded-lg p-0.5">
            <button
              type="button"
              onClick={() => handleZoomStep(0.8)}
              aria-label="Zoom in 3D map"
              title="Zoom in"
              className="p-1 text-[#A9C8E2] hover:text-white rounded"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => handleZoomStep(1.25)}
              aria-label="Zoom out 3D map"
              title="Zoom out"
              className="p-1 text-[#A9C8E2] hover:text-white rounded"
            >
              <Minus className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={handleResetView}
              aria-label="Reset 3D map view"
              title="Reset / Fit view"
              className="p-1 text-[#A9C8E2] hover:text-[#7AF3FF] rounded"
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="map-fullscreen-toggle"
              onClick={() => setIsFullscreen((f) => !f)}
              aria-label={isFullscreen ? 'Exit fullscreen map' : 'Fullscreen 3D map'}
              title={isFullscreen ? 'Exit Fullscreen (Esc)' : 'Fullscreen'}
              className="p-1 text-[#A9C8E2] hover:text-[#7AF3FF] rounded"
            >
              {isFullscreen ? (
                <Minimize2 className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Expand className="w-3.5 h-3.5" aria-hidden="true" />
              )}
            </button>
          </div>

          {isFullscreen && (
            <button
              type="button"
              data-testid="map-fullscreen-close"
              onClick={() => setIsFullscreen(false)}
              aria-label="Close fullscreen map"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#0EA5C6] hover:bg-[#38E1FF] text-[#021018] text-xs font-medium"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
              Close
            </button>
          )}
        </div>
      </div>

      {/* Interactive 3D WebGL Viewport Stage */}
      <div
        onMouseLeave={() => setHoveredHotspot(null)}
        className="relative flex-1 min-h-[300px] sm:min-h-[380px] lg:min-h-0 bg-[#020814] overflow-hidden"
      >
        <div
          ref={stageRef}
          data-testid="webgl-3d-stage"
          className="absolute inset-0 w-full h-full"
        />

        {!webglReady && (
          <div className="absolute inset-0 flex items-center justify-center p-6 text-xs text-[#8FB3D1]">
            WebGL hardware context unavailable in this browser session.
          </div>
        )}

        {/* Projected 3D Institution & Geographic Risk Hotspot Callout Pins */}
        {overlayPins
          .filter(({ hotspot }) => snapshot.riskHotspots.some((h) => h.id === hotspot.id))
          .map(({ hotspot, x, y, visible }) => {
          if (!visible) return null;
          const isSelected =
            hotspot.id === selectedHotspotId ||
            (selectedCaseId && hotspot.relatedCaseId === selectedCaseId);
          const isHigh = hotspot.severity === 'CRITICAL' || hotspot.severity === 'HIGH';
          const anchorOffset =
            hotspot.id === 'hub-tenant-orbis-demo'
              ? 'translate(-94%, -106%)'
              : hotspot.id === 'hub-tenant-velora-demo'
                ? 'translate(-6%, -106%)'
                : hotspot.id === 'hub-tenant-northstar-demo'
                  ? 'translate(-78%, -106%)'
                  : 'translate(-50%, -108%)';

          return (
            <button
              key={hotspot.id}
              type="button"
              data-testid={`hotspot-pin-${hotspot.id}`}
              style={{
                transform: `translate(${Math.round(x)}px, ${Math.round(y)}px) ${anchorOffset}`,
              }}
              onMouseEnter={() => setHoveredHotspot({ hotspot, x, y })}
              onMouseLeave={() => setHoveredHotspot(null)}
              onFocus={() => setHoveredHotspot({ hotspot, x, y })}
              onBlur={() => setHoveredHotspot(null)}
              onClick={() => {
                onSelectHotspot(hotspot);
                if (hotspot.isInstitutionHub && isP1 && bankScope !== hotspot.bankId) {
                  // Clicking an institution hub focuses its incident; header/map pill lets analyst isolate or show all
                }
              }}
              className={`absolute top-0 left-0 z-10 px-2 py-1 rounded-lg border backdrop-blur-xs shadow-xs transition-shadow text-left flex items-center gap-1.5 whitespace-nowrap ${
                isSelected
                  ? 'bg-[#07142A]/90 border-[#7AF3FF] ring-2 ring-[#38E1FF]/30 shadow-[0_0_18px_rgba(56,225,255,0.35)]'
                  : isHigh
                    ? 'bg-[#1A0A12]/85 border-[#FF3B4E]/60 hover:border-[#FF3B4E] shadow-[0_0_14px_rgba(255,59,78,0.35)]'
                    : 'bg-[#07142A]/85 border-[#1E4A6E] hover:border-[#38E1FF]'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  isHigh
                    ? 'bg-[#FF3B4E] shadow-[0_0_8px_#FF3B4E]'
                    : hotspot.severity === 'MEDIUM'
                      ? 'bg-[#FBBF24]'
                      : hotspot.isInstitutionHub
                        ? 'bg-[#34D399] shadow-[0_0_8px_#34D399]'
                        : 'bg-[#38E1FF]'
                }`}
              />
              <span className="text-[11px] font-semibold text-[#E6F6FF]">
                {hotspot.isInstitutionHub
                  ? hotspot.bankShortName
                  : hotspot.locationLabel.split('·')[0].trim()}
              </span>
              {hotspot.activeAlertCount > 0 && (
                <span
                  className={`font-mono text-[9.5px] font-semibold px-1 rounded ${
                    isHigh
                      ? 'bg-[#FF3B4E]/20 text-[#FF8A95]'
                      : 'bg-[#FBBF24]/20 text-[#FCD34D]'
                  }`}
                >
                  {hotspot.activeAlertCount} alert{hotspot.activeAlertCount === 1 ? '' : 's'}
                </span>
              )}
            </button>
          );
        })}

        {/* Unknown Boundary 3D Projected Label */}
        {boundaryPin && boundaryPin.visible && (
          <div
            style={{
              transform: `translate(${Math.round(boundaryPin.x)}px, ${Math.round(boundaryPin.y)}px) translate(-50%, -100%)`,
            }}
            className="pointer-events-none absolute top-0 left-0 z-10 px-2 py-0.5 rounded bg-[#07142A]/85 border border-dashed border-[#94A3B8] font-mono text-[9.5px] font-medium text-[#A9C8E2] whitespace-nowrap"
          >
            UNKNOWN BOUNDARY
          </div>
        )}

        {/* Compact Hover Tooltip (Bank, Location, Risk Level, Active Alert Count, Related Case ID) */}
        {hoveredHotspot && (
          <div
            data-testid="map-hotspot-tooltip"
            style={{
              left: `${Math.min(Math.max(12, hoveredHotspot.x + 14), 460)}px`,
              top: `${Math.max(12, hoveredHotspot.y - 12)}px`,
            }}
            className="pointer-events-none absolute z-20 w-[236px] bg-[#07142A]/95 border border-[#1E4A6E] rounded-xl p-2.5 shadow-[0_8px_30px_rgba(0,0,0,0.5)] backdrop-blur-sm text-xs space-y-1.5"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[#E6F6FF] truncate">
                {hoveredHotspot.hotspot.bankName}
              </span>
              <span
                className={`font-mono text-[9.5px] font-semibold px-1.5 py-0.5 rounded border shrink-0 ${severityBadgeClasses(
                  hoveredHotspot.hotspot.severity
                )}`}
              >
                {hoveredHotspot.hotspot.severity}
              </span>
            </div>
            <div className="text-[11px] text-[#A9C8E2] truncate">
              {hoveredHotspot.hotspot.locationLabel}
            </div>
            <div className="pt-1 border-t border-[#12304A] grid grid-cols-2 gap-1 text-[10.5px] font-mono">
              <div>
                <span className="text-[#8FB3D1] block text-[9.5px]">Active Alerts</span>
                <span className="font-semibold text-[#E6F6FF]">
                  {hoveredHotspot.hotspot.activeAlertCount}
                </span>
              </div>
              <div>
                <span className="text-[#8FB3D1] block text-[9.5px]">Related Case</span>
                <span className="font-semibold text-[#7AF3FF]">
                  {hoveredHotspot.hotspot.relatedCaseId ?? 'None'}
                </span>
              </div>
            </div>
          </div>
        )}

        {/* Subtle 3D Camera Interaction Hint */}
        <div className="pointer-events-none hidden sm:flex items-center gap-1.5 absolute bottom-2.5 left-3 bg-[#07142A]/80 border border-[#12304A] rounded-md px-2 py-0.5 text-[10px] text-[#8FB3D1]">
          <span>Drag to rotate 3D · Scroll to zoom · Click hotspot to inspect</span>
        </div>
      </div>

      {/* Concise Risk Semantics Legend Footer */}
      <div className="px-3.5 py-2 border-t border-[#12304A] bg-[#06101F] flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11px] text-[#8FB3D1] shrink-0">
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#FF3B4E] inline-block" />
            High-Risk Signal
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#FBBF24] inline-block" />
            Review Signal
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#38E1FF] inline-block" />
            Institution / Verified Link
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#34D399] inline-block" />
            Healthy Bank
          </span>
          {isP1 && bankScope === 'ALL_AUTHORIZED' && (
            <span className="inline-flex items-center gap-1.5 text-[#C4B5FD]">
              <span className="w-3.5 border-t-2 border-dashed border-[#A78BFA] inline-block" />
              Inferred Signal (Not Money Movement)
            </span>
          )}
        </div>
        <span className="font-mono text-[10px] text-[#8FB3D1]">
          Signals indicate risk activity, not confirmed fund settlement
        </span>
      </div>
    </section>
  );

  return (
    <>
      {isFullscreen && (
        <div
          aria-hidden="true"
          onClick={() => setIsFullscreen(false)}
          className="fixed inset-0 z-40 bg-[#010409]/70 backdrop-blur-xs"
        />
      )}
      {mapCardContent}
    </>
  );
}
