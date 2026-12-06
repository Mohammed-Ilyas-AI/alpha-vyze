/**
 * Synthetic multi-bank network replay used for the Command Center's live layer (map flows, network
 * activity and the "today" transaction counter). It is deterministic per IST calendar day and per
 * bank id, and is ALWAYS labelled SYNTHETIC REPLAY in the UI. Scored/real records come from the
 * workspace snapshot, never from here.
 */

import type { ConnectedBankSummary } from './types';

export const SYNTHETIC_LABEL = 'Synthetic replay';

/** One fixed colour per bank, shared by the map, KPI cards and agent card. */
export const BANK_COLOR_BY_ID: Record<string, string> = {
  'tenant-velora-demo': '#34D399',
  'tenant-northstar-demo': '#60A5FA',
  'tenant-orbis-demo': '#C084FC',
};
export const bankColorOf = (id: string, i = 0) =>
  BANK_COLOR_BY_ID[id] ?? ['#34D399', '#60A5FA', '#C084FC', '#F472B6', '#FBBF24'][i % 5];

/** Major Indian cities (approximate public coordinates) used for branches and labels. */
export const NETWORK_CITIES: Array<{ name: string; lat: number; lng: number; weight: number }> = [
  { name: 'New Delhi', lat: 28.61, lng: 77.21, weight: 1 },
  { name: 'Mumbai', lat: 19.08, lng: 72.88, weight: 1 },
  { name: 'Bengaluru', lat: 12.97, lng: 77.59, weight: 0.9 },
  { name: 'Chennai', lat: 13.08, lng: 80.27, weight: 0.9 },
  { name: 'Kolkata', lat: 22.57, lng: 88.36, weight: 0.9 },
  { name: 'Hyderabad', lat: 17.39, lng: 78.49, weight: 0.85 },
  { name: 'Pune', lat: 18.52, lng: 73.86, weight: 0.7 },
  { name: 'Ahmedabad', lat: 23.02, lng: 72.57, weight: 0.7 },
  { name: 'Jaipur', lat: 26.91, lng: 75.79, weight: 0.6 },
  { name: 'Lucknow', lat: 26.85, lng: 80.95, weight: 0.6 },
  { name: 'Indore', lat: 22.72, lng: 75.86, weight: 0.5 },
  { name: 'Bhopal', lat: 23.26, lng: 77.41, weight: 0.5 },
  { name: 'Nagpur', lat: 21.15, lng: 79.09, weight: 0.5 },
  { name: 'Patna', lat: 25.6, lng: 85.14, weight: 0.5 },
  { name: 'Bhubaneswar', lat: 20.3, lng: 85.82, weight: 0.45 },
  { name: 'Kochi', lat: 9.93, lng: 76.27, weight: 0.45 },
  { name: 'Coimbatore', lat: 11.0, lng: 76.96, weight: 0.45 },
  { name: 'Madurai', lat: 9.93, lng: 78.12, weight: 0.4 },
  { name: 'Visakhapatnam', lat: 17.69, lng: 83.3, weight: 0.45 },
  { name: 'Guwahati', lat: 26.14, lng: 91.74, weight: 0.45 },
  { name: 'Chandigarh', lat: 30.73, lng: 76.78, weight: 0.45 },
  { name: 'Surat', lat: 21.17, lng: 72.83, weight: 0.5 },
  { name: 'Kanpur', lat: 26.45, lng: 80.33, weight: 0.45 },
  { name: 'Varanasi', lat: 25.32, lng: 83.0, weight: 0.4 },
  { name: 'Raipur', lat: 21.25, lng: 81.63, weight: 0.35 },
  { name: 'Goa', lat: 15.5, lng: 74.12, weight: 0.3 },
  { name: 'Amritsar', lat: 31.63, lng: 74.87, weight: 0.4 },
  { name: 'Srinagar', lat: 34.08, lng: 74.8, weight: 0.3 },
  { name: 'Thiruvananthapuram', lat: 8.52, lng: 76.94, weight: 0.35 },
  { name: 'Vijayawada', lat: 16.51, lng: 80.65, weight: 0.35 },
];

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export interface BankBranch {
  id: string;
  bankId: string;
  city: string;
  lat: number;
  lng: number;
  isHq: boolean;
}

/** Deterministic synthetic branch footprint for a bank: its hub plus 7–9 branch cities. */
export function branchesFor(bank: ConnectedBankSummary): BankBranch[] {
  const rnd = mulberry32(hashString(bank.id));
  const out: BankBranch[] = [
    { id: `${bank.id}:hq`, bankId: bank.id, city: bank.syntheticHubCity, lat: bank.syntheticCoords.lat, lng: bank.syntheticCoords.lng, isHq: true },
  ];
  const pool = NETWORK_CITIES.filter((c) => Math.hypot(c.lat - bank.syntheticCoords.lat, c.lng - bank.syntheticCoords.lng) > 0.6);
  // Weighted pick, nearer and bigger cities preferred.
  const scored = pool
    .map((c) => {
      const d = Math.hypot(c.lat - bank.syntheticCoords.lat, c.lng - bank.syntheticCoords.lng);
      return { c, s: c.weight * (1.4 - Math.min(1, d / 22)) + rnd() * 0.7 };
    })
    .sort((a, b) => b.s - a.s);
  const n = 7 + Math.floor(rnd() * 3);
  for (const { c } of scored.slice(0, n)) {
    out.push({ id: `${bank.id}:${c.name}`, bankId: bank.id, city: c.name, lat: c.lat, lng: c.lng, isHq: false });
  }
  return out;
}

const IST_OFFSET_MS = 5.5 * 3600 * 1000;

/** Intraday payment rate shape (txn/s, before bank weight): overnight trough, 11:00 and 19:30 peaks. */
function rateAt(hour: number): number {
  const g = (h: number, w: number) => Math.exp(-((hour - h) ** 2) / (2 * w * w));
  return 2.2 + 13 * g(11.2, 2.4) + 15 * g(19.6, 2.2) + 6 * g(15, 1.6);
}

/** Integral of rateAt from 0 to h (numerical, 2-minute steps), in transactions. */
function cumulative(h: number): number {
  const step = 1 / 30;
  let sum = 0;
  for (let t = 0; t < h; t += step) sum += rateAt(Math.min(h, t + step / 2)) * Math.min(step, h - t) * 3600;
  return sum;
}

export interface NetworkSnapshot {
  /** Transactions streamed today across the given banks (synthetic). */
  totalToday: number;
  /** Same time yesterday (synthetic, different day seed). */
  totalYesterdaySameTime: number;
  perBank: Array<{ bankId: string; today: number; deltaPct: number }>;
  txPerSec: number;
  anomaliesToday: number;
  /** Hourly counts for the last 24 hours, oldest first. */
  hourly: number[];
  istHour: number;
}

function bankWeight(bankId: string): number {
  return 0.75 + (hashString(bankId) % 1000) / 1000 * 0.6;
}
function dayFactor(dayIndex: number, bankId: string): number {
  const r = mulberry32(hashString(`${bankId}:${dayIndex}`))();
  return 0.92 + r * 0.16;
}

export function networkAt(banks: ConnectedBankSummary[], nowMs = Date.now()): NetworkSnapshot {
  const ist = nowMs + IST_OFFSET_MS;
  const dayIndex = Math.floor(ist / 86400000);
  const hour = (ist % 86400000) / 3600000;
  const base = cumulative(hour);
  let totalToday = 0;
  let totalY = 0;
  let rate = 0;
  const perBank = banks.map((b) => {
    const w = bankWeight(b.id);
    const today = Math.floor(base * w * dayFactor(dayIndex, b.id));
    const y = Math.floor(base * w * dayFactor(dayIndex - 1, b.id));
    totalToday += today;
    totalY += y;
    rate += rateAt(hour) * w * dayFactor(dayIndex, b.id);
    return { bankId: b.id, today, deltaPct: y ? ((today - y) / y) * 100 : 0 };
  });
  const hourly: number[] = [];
  const wsum = banks.reduce((s, b) => s + bankWeight(b.id), 0);
  for (let k = 23; k >= 0; k--) {
    const h = (((hour - k) % 24) + 24) % 24;
    hourly.push(Math.round(rateAt(Math.floor(h) + 0.5) * 3600 * wsum));
  }
  return {
    totalToday,
    totalYesterdaySameTime: totalY,
    perBank,
    txPerSec: rate,
    anomaliesToday: Math.floor(totalToday * 0.0018),
    hourly,
    istHour: hour,
  };
}
