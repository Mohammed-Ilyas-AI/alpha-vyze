/**
 * ALPHA VYZE — Cartographic Geography & Configured Synthetic Hub Registry
 * Genuine equirectangular/Mercator projection for World & India banking corridors.
 * All institution hub coordinates are explicitly configured synthetic / schematic locations.
 */

import type { TenantId } from './types';

export type LngLat = [number, number]; // [longitude, latitude]

export interface MapBounds {
  minLng: number;
  maxLng: number;
  minLat: number;
  maxLat: number;
}

export const MAP_VIEW_BOUNDS: Record<'india' | 'global' | 'banks', MapBounds> = {
  india: { minLng: 64.5, maxLng: 99.5, minLat: 5.5, maxLat: 36.8 },
  global: { minLng: -162, maxLng: 168, minLat: -52, maxLat: 72 },
  banks: { minLng: 68.5, maxLng: 91.5, minLat: 8.5, maxLat: 30.8 },
};

export interface SyntheticHubLocation {
  id: string;
  label: string;
  shortLabel: string;
  city: string;
  coords: LngLat; // [lng, lat]
  kind: 'BANK' | 'CITY' | 'BOUNDARY';
  tenantId?: TenantId;
  note: string;
}

/** Configured synthetic locations matching scenarioKit.ts (never real bank branches) */
export const SYNTHETIC_BANK_LOCATIONS: Record<TenantId, SyntheticHubLocation> = {
  'tenant-velora-demo': {
    id: 'tenant-velora-demo',
    label: 'Velora Demo Bank',
    shortLabel: 'Velora',
    city: 'Chennai · Synthetic Core',
    coords: [80.27, 13.08],
    kind: 'BANK',
    tenantId: 'tenant-velora-demo',
    note: 'Configured synthetic HQ for Velora Demo Bank (primary tenant)',
  },
  'tenant-northstar-demo': {
    id: 'tenant-northstar-demo',
    label: 'Northstar Demo Bank',
    shortLabel: 'Northstar',
    city: 'Mumbai · Synthetic Hub',
    coords: [72.88, 19.08],
    kind: 'BANK',
    tenantId: 'tenant-northstar-demo',
    note: 'Configured synthetic clearing hub for Northstar Demo Bank (P1 partner)',
  },
  'tenant-orbis-demo': {
    id: 'tenant-orbis-demo',
    label: 'Orbis Demo Bank',
    shortLabel: 'Orbis',
    city: 'Bengaluru · Synthetic Hub',
    coords: [77.59, 12.97],
    kind: 'BANK',
    tenantId: 'tenant-orbis-demo',
    note: 'Configured synthetic hub for Orbis Demo Bank (P1 partner)',
  },
};

export const SYNTHETIC_CITY_COORDS: Record<string, LngLat> = {
  Chennai: [80.27, 13.08],
  Bengaluru: [77.59, 12.97],
  Hyderabad: [78.49, 17.39],
  Mumbai: [72.88, 19.08],
  Coimbatore: [76.96, 11.02],
  Pune: [73.86, 18.52],
  Noida: [77.39, 28.54],
};

/** Schematic external egress point outside connected bank perimeter */
export const UNKNOWN_BOUNDARY_COORDS: Record<'india' | 'global' | 'banks', LngLat> = {
  india: [92.4, 15.6],
  global: [112.0, 12.5],
  banks: [88.6, 16.4],
};

/** Mercator latitude transform */
function mercatorY(latDeg: number): number {
  const clamped = Math.max(-80, Math.min(80, latDeg));
  const rad = (clamped * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + rad / 2));
}

export function projectLngLat(
  coord: LngLat,
  bounds: MapBounds,
  width: number,
  height: number,
  padding = 24
): { x: number; y: number } {
  const [lng, lat] = coord;
  const usableW = width - padding * 2;
  const usableH = height - padding * 2;

  const xRatio = (lng - bounds.minLng) / (bounds.maxLng - bounds.minLng);
  const yMin = mercatorY(bounds.minLat);
  const yMax = mercatorY(bounds.maxLat);
  const yRatio = (mercatorY(lat) - yMin) / (yMax - yMin);

  return {
    x: padding + xRatio * usableW,
    y: padding + (1 - yRatio) * usableH,
  };
}

export function polygonToSvgPath(
  ring: LngLat[],
  bounds: MapBounds,
  width: number,
  height: number,
  padding = 24
): string {
  if (ring.length === 0) return '';
  return (
    ring
      .map((pt, idx) => {
        const { x, y } = projectLngLat(pt, bounds, width, height, padding);
        return `${idx === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`;
      })
      .join(' ') + ' Z'
  );
}

/** High-detail cartographic India mainland coastline polygon [lng, lat] */
export const INDIA_MAINLAND_POLYGON: LngLat[] = [
  [74.4, 36.9], [75.8, 36.2], [77.8, 35.5], [78.9, 34.3], [78.5, 32.7],
  [79.0, 31.4], [80.2, 30.4], [81.0, 29.0], [82.2, 28.2], [84.1, 27.5],
  [85.9, 26.7], [88.0, 26.5], [88.2, 27.8], [88.9, 27.9], [89.6, 26.8],
  [91.6, 26.9], [92.1, 27.7], [94.2, 28.9], [96.1, 29.2], [97.4, 28.1],
  [97.0, 27.1], [95.4, 26.6], [94.7, 25.4], [94.3, 24.4], [93.4, 23.2],
  [92.9, 22.0], [92.3, 23.6], [91.5, 24.2], [91.8, 25.1], [89.9, 25.3],
  [89.0, 26.2], [88.4, 25.2], [88.9, 23.6], [89.0, 21.7], [87.8, 21.6],
  [87.0, 20.8], [86.5, 19.9], [85.2, 19.3], [83.4, 17.8], [82.3, 16.6],
  [81.1, 15.9], [80.1, 15.3], [80.2, 13.8], [80.3, 13.0], [79.8, 11.6],
  [79.8, 10.3], [79.1, 9.3], [78.2, 8.8], [77.55, 8.08], [76.9, 8.5],
  [76.3, 9.9], [75.8, 11.2], [75.1, 12.4], [74.6, 13.9], [74.1, 15.2],
  [73.4, 16.9], [72.9, 18.4], [72.8, 19.4], [72.7, 20.8], [72.9, 21.6],
  [72.2, 21.6], [71.5, 20.8], [70.4, 20.9], [69.0, 22.3], [70.2, 22.9],
  [69.7, 23.2], [68.4, 23.7], [69.5, 24.3], [71.0, 24.4], [70.5, 26.0],
  [69.6, 26.9], [70.8, 27.9], [72.6, 29.0], [73.9, 30.2], [74.6, 31.7],
  [74.9, 32.8], [73.9, 34.3], [74.4, 36.9],
];

export const SRI_LANKA_POLYGON: LngLat[] = [
  [80.0, 9.8], [80.8, 9.2], [81.6, 8.0], [81.8, 7.0], [81.2, 6.1],
  [80.2, 6.0], [79.8, 7.0], [79.9, 8.4], [80.0, 9.8],
];

/** Neighboring South Asia landmass backdrop for India viewport context */
export const SOUTH_ASIA_BACKDROP_POLYGONS: LngLat[][] = [
  // Pakistan / Afghanistan / Iran west edge
  [
    [61.5, 25.2], [66.8, 25.1], [68.8, 23.6], [70.9, 24.5], [70.4, 26.6],
    [71.1, 28.0], [73.5, 29.8], [74.6, 31.6], [73.8, 34.4], [74.4, 36.8],
    [71.0, 37.2], [65.0, 36.8], [61.5, 34.5], [61.5, 25.2],
  ],
  // Himalayan / Tibet / Myanmar east & north backdrop
  [
    [74.4, 36.8], [77.8, 35.4], [79.1, 34.1], [80.4, 30.2], [83.3, 27.4],
    [88.1, 26.5], [91.6, 27.7], [97.3, 27.8], [98.8, 25.2], [98.5, 19.5],
    [97.4, 16.5], [94.4, 16.2], [93.2, 19.5], [92.2, 21.8], [92.9, 22.2],
    [92.2, 23.7], [90.1, 25.2], [88.9, 22.0], [92.2, 21.8], [96.8, 12.2],
    [101.5, 13.5], [103.0, 24.0], [102.0, 37.5], [74.4, 36.8],
  ],
];

/** Simplified accurate world continent polygons [lng, lat] for Global viewport */
export const WORLD_CONTINENT_POLYGONS: LngLat[][] = [
  // North America
  [
    [-166, 65], [-156, 71], [-136, 69], [-112, 68], [-94, 62], [-80, 62],
    [-64, 58], [-55, 51], [-66, 44], [-75, 36], [-81, 25], [-89, 30],
    [-97, 26], [-96, 19], [-88, 21], [-83, 10], [-78, 8], [-85, 10],
    [-94, 15], [-105, 20], [-114, 31], [-121, 35], [-125, 48], [-138, 59],
    [-152, 58], [-164, 55], [-166, 65],
  ],
  // Greenland
  [
    [-52, 60], [-42, 60], [-22, 70], [-18, 80], [-42, 82], [-64, 76], [-54, 66], [-52, 60],
  ],
  // South America
  [
    [-78, 9], [-71, 12], [-61, 10], [-50, 1], [-35, -6], [-38, -14],
    [-41, -22], [-53, -34], [-65, -42], [-68, -54], [-74, -52], [-73, -38],
    [-71, -18], [-81, -5], [-79, 2], [-78, 9],
  ],
  // Europe
  [
    [-9, 37], [-9, 43], [-2, 43], [-5, 48], [2, 51], [8, 54], [11, 58],
    [5, 61], [15, 68], [28, 71], [42, 67], [58, 68], [60, 55], [46, 48],
    [38, 45], [29, 41], [23, 37], [15, 38], [13, 44], [5, 43], [-5, 36], [-9, 37],
  ],
  // UK & Ireland
  [
    [-6, 50], [1, 51], [1, 55], [-3, 58], [-6, 57], [-5, 53], [-6, 50],
  ],
  // Africa
  [
    [-17, 15], [-13, 28], [-6, 36], [10, 37], [25, 32], [33, 31], [43, 12],
    [51, 11], [41, -2], [40, -15], [33, -26], [20, -35], [15, -26],
    [12, -6], [9, 4], [-5, 5], [-15, 11], [-17, 15],
  ],
  // Madagascar
  [
    [44, -25], [47, -25], [50, -14], [49, -12], [44, -18], [44, -25],
  ],
  // Asia (Middle East + Eurasia + SE Asia, excluding detailed India overlaid separately)
  [
    [35, 36], [42, 41], [52, 40], [58, 55], [60, 68], [85, 73], [115, 73],
    [142, 70], [170, 66], [160, 56], [141, 52], [134, 42], [126, 35],
    [122, 31], [120, 23], [109, 20], [109, 12], [103, 2], [99, 8],
    [98, 16], [94, 18], [89, 22], [80, 13], [77, 8], [72, 20], [67, 25],
    [56, 26], [59, 22], [50, 15], [44, 13], [35, 29], [35, 36],
  ],
  // Japan
  [
    [130, 32], [136, 34], [141, 38], [145, 44], [141, 45], [137, 37], [131, 34], [130, 32],
  ],
  // Indonesia / Borneo / Sumatra
  [
    [95, 5], [105, -6], [115, -8], [114, -6], [104, -2], [96, 4], [95, 5],
  ],
  [
    [109, 1], [118, 6], [119, -3], [111, -3], [109, 1],
  ],
  // Australia
  [
    [114, -22], [122, -17], [131, -12], [137, -15], [143, -11], [153, -27],
    [150, -37], [140, -38], [130, -32], [115, -34], [113, -26], [114, -22],
  ],
  // New Zealand
  [
    [167, -46], [173, -42], [178, -37], [174, -35], [170, -43], [167, -46],
  ],
];
