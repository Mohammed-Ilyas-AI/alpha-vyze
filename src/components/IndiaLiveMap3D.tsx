import { useEffect, useMemo, useRef, useState } from 'react';
import { Building2, Crosshair, FileSearch, FolderKanban, Layers, Maximize2, Minimize2, Orbit, X } from 'lucide-react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import type { BankScope, RiskHotspotRecord, RiskSignalArc, WorkspaceSnapshot } from '../domain/types';
import { branchesFor, networkAt, NETWORK_CITIES, SYNTHETIC_LABEL, bankColorOf } from '../domain/syntheticNetwork';
import type { BankBranch } from '../domain/syntheticNetwork';
import { buildCityClusters, buildTerrainData, buildTerrainMesh, heightAt, SEA_Y, toWorld } from './map3d/indiaTerrain';
import type { TerrainData } from './map3d/indiaTerrain';

/**
 * Command Center live 3D map: displaced relief terrain of India, instanced city clusters, bank HQ
 * and branch nodes, animated multi-colour flow arcs, pulsing risk hotspots and fraud clusters.
 * Hotspots, alerts and cases come from the workspace snapshot; branch footprints and network
 * throughput are a labelled synthetic replay.
 */

const SHORT_NAME: Record<string, string> = { 'tenant-velora-demo': 'Vaigai', 'tenant-northstar-demo': 'Konkan', 'tenant-orbis-demo': 'Nandi' };

const SEV_HEX: Record<string, string> = { CRITICAL: '#FF3B4E', HIGH: '#FF7A1A', MEDIUM: '#FBBF24', LOW: '#38BDF8', NORMAL: '#34D399' };
const ARC_HEX: Record<RiskSignalArc['severity'], string> = {
  HIGH_RISK: '#FF3B4E',
  REVIEW: '#FB923C',
  VERIFIED_REL: '#22D3EE',
  INFERRED: '#A78BFA',
  BOUNDARY: '#94A3B8',
};

type LayerKey = 'flow' | 'hotspots' | 'banks' | 'clusters' | 'trails';
const LAYERS: Array<{ k: LayerKey; l: string }> = [
  { k: 'flow', l: 'Transaction Flow' },
  { k: 'hotspots', l: 'Risk Hotspots' },
  { k: 'banks', l: 'Bank Nodes' },
  { k: 'clusters', l: 'Fraud Clusters' },
  { k: 'trails', l: 'Anomaly Trails' },
];

interface Props {
  snapshot: WorkspaceSnapshot;
  selectedHotspotId: string | null;
  bankScope: BankScope;
  onSelectBankScope: (scope: BankScope) => void;
  onSelectHotspot: (hotspot: RiskHotspotRecord) => void;
  onOpenCase?: (caseId: string, section?: string) => void;
}

type Pick = { kind: 'hotspot'; id: string } | { kind: 'bank'; id: string; branch: BankBranch };

interface Ctx {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  composer: EffectComposer;
  bloom: UnrealBloomPass;
  terrain: TerrainData;
  dyn: THREE.Group;
  layers: Record<LayerKey, THREE.Group>;
  timed: Array<{ uniforms: { uTime: { value: number } } }>;
  spinners: THREE.Object3D[];
  pickables: Array<{ obj: THREE.Object3D; pick: Pick; layer: LayerKey }>;
  labels: Map<string, THREE.Vector3>;
  home: { pos: THREE.Vector3; target: THREE.Vector3 };
}

const ARC_VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const ARC_FRAG = /* glsl */ `
uniform vec3 uColor; uniform float uTime; uniform float uSpeed; uniform float uOffset; uniform float uDash; uniform float uOpacity; uniform float uPulses;
varying vec2 vUv;
void main() {
  float x = vUv.x;
  float p = fract(x * uPulses - uTime * uSpeed + uOffset);
  float head = smoothstep(0.62, 0.98, p) * (1.0 - smoothstep(0.98, 1.0, p));
  float dash = uDash > 0.5 ? step(0.45, fract(x * 46.0 - uTime * 0.6)) : 1.0;
  float ends = smoothstep(0.0, 0.05, x) * (1.0 - smoothstep(0.95, 1.0, x));
  float a = (0.13 + head * 1.25) * dash * ends * uOpacity;
  gl_FragColor = vec4(uColor * (0.85 + head * 2.6), a);
}`;
const RING_FRAG = /* glsl */ `
uniform vec3 uColor; uniform float uTime; uniform float uOpacity;
varying vec2 vUv;
void main() {
  float r = length(vUv - 0.5) * 2.0;
  if (r > 1.0) discard;
  float rings = 0.0;
  for (int i = 0; i < 3; i++) {
    float t = fract(uTime * 0.45 + float(i) / 3.0);
    rings += smoothstep(0.07, 0.0, abs(r - t)) * (1.0 - t);
  }
  float core = smoothstep(0.22, 0.0, r);
  float disc = (1.0 - r) * 0.18;
  gl_FragColor = vec4(uColor * 1.9, (rings + core * 0.9 + disc) * uOpacity);
}`;
const BEAM_FRAG = /* glsl */ `
uniform vec3 uColor; uniform float uTime;
varying vec2 vUv;
void main() {
  float a = pow(1.0 - vUv.y, 1.6) * (0.55 + 0.25 * sin(uTime * 4.0 + vUv.y * 9.0));
  gl_FragColor = vec4(uColor * 2.2, a);
}`;

function shader(frag: string, color: string, extra: Record<string, { value: number }> = {}) {
  return new THREE.ShaderMaterial({
    vertexShader: ARC_VERT,
    fragmentShader: frag,
    uniforms: { uColor: { value: new THREE.Color(color) }, uTime: { value: 0 }, uOpacity: { value: 1 }, ...extra },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
}

function disposeTree(obj: THREE.Object3D) {
  obj.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.geometry) m.geometry.dispose();
    const mat = m.material as THREE.Material | THREE.Material[] | undefined;
    if (Array.isArray(mat)) mat.forEach((x) => x.dispose());
    else mat?.dispose();
  });
}

export function IndiaLiveMap3D({ snapshot, selectedHotspotId, bankScope, onSelectBankScope, onSelectHotspot, onOpenCase }: Props) {
  const sectionRef = useRef<HTMLElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const ctxRef = useRef<Ctx | null>(null);
  const labelEls = useRef(new Map<string, HTMLElement>());
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [layers, setLayers] = useState<Record<LayerKey, boolean>>({ flow: true, hotspots: true, banks: true, clusters: true, trails: true });
  const [showLayers, setShowLayers] = useState(true);
  const [autoOrbit, setAutoOrbit] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const [showAllBanks, setShowAllBanks] = useState(false);
  const [hover, setHover] = useState<{ pick: Pick; x: number; y: number } | null>(null);
  const [selected, setSelected] = useState<{ pick: Pick; x: number; y: number } | null>(null);
  const [zoomedIn, setZoomedIn] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const autoOrbitRef = useRef(autoOrbit);
  autoOrbitRef.current = autoOrbit;
  const layersRef = useRef(layers);
  layersRef.current = layers;

  const banks = snapshot.connectedBanks;
  const hotspots = snapshot.riskHotspots;
  const arcs = snapshot.riskSignalArcs;
  const branches = useMemo(() => banks.flatMap((b) => branchesFor(b)), [banks]);
  const bankColor = useMemo(() => new Map<string, string>(banks.map((b, i) => [b.id, bankColorOf(b.id, i)])), [banks]);
  const net = useMemo(() => networkAt(banks, now), [banks, now]);
  const riskNodes = hotspots.filter((h) => h.severity !== 'NORMAL').length;

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // ---- One-time scene setup ----
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let raf = 0;
    let visible = true;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    } catch {
      setFailed(true);
      return;
    }
    renderer.setPixelRatio(Math.min(1.5, window.devicePixelRatio || 1));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.3;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.domElement.style.display = 'block';
    renderer.domElement.setAttribute('aria-hidden', 'true');
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const BG = 0x0d2a46; // deep ocean blue horizon instead of black
    scene.background = new THREE.Color(BG);
    scene.fog = new THREE.Fog(BG, 40, 95);
    const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 400);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.07;
    controls.minDistance = 4;
    controls.maxDistance = 70;
    controls.maxPolarAngle = 1.32;
    controls.minPolarAngle = 0.05;
    controls.autoRotateSpeed = 0.35;
    controls.zoomSpeed = 0.9;

    scene.add(new THREE.HemisphereLight(0xcfe0ff, 0x5a4632, 1.5));
    const sun = new THREE.DirectionalLight(0xfff0d8, 3.4);
    sun.position.set(-16, 22, -12);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const sc = sun.shadow.camera as THREE.OrthographicCamera;
    sc.left = -22;
    sc.right = 22;
    sc.top = 22;
    sc.bottom = -22;
    sc.near = 1;
    sc.far = 80;
    sun.shadow.bias = -0.0006;
    sun.shadow.normalBias = 0.02;
    scene.add(sun);
    const rim = new THREE.DirectionalLight(0x6fa8ff, 0.5);
    rim.position.set(14, 8, 18);
    scene.add(rim);

    const sea = new THREE.Mesh(
      new THREE.PlaneGeometry(400, 400),
      new THREE.MeshStandardMaterial({ color: 0x0b1828, roughness: 0.55, metalness: 0.25 })
    );
    sea.rotation.x = -Math.PI / 2;
    sea.position.y = SEA_Y - 0.06;
    sea.receiveShadow = true;
    scene.add(sea);

    const composer = new EffectComposer(renderer);
    composer.addPass(new RenderPass(scene, camera));
    const bloom = new UnrealBloomPass(new THREE.Vector2(512, 512), 0.36, 0.3, 0.88);
    composer.addPass(bloom);
    composer.addPass(new OutputPass());

    const dyn = new THREE.Group();
    scene.add(dyn);
    const layerGroups = {
      flow: new THREE.Group(),
      hotspots: new THREE.Group(),
      banks: new THREE.Group(),
      clusters: new THREE.Group(),
      trails: new THREE.Group(),
    } as Record<LayerKey, THREE.Group>;
    Object.values(layerGroups).forEach((g) => dyn.add(g));

    const home = { pos: new THREE.Vector3(), target: new THREE.Vector3(0.9, 0, 1.6) };
    const fit = () => {
      const w = host.clientWidth || 800;
      const h = host.clientHeight || 450;
      renderer.setSize(w, h, false);
      renderer.domElement.style.width = '100%';
      renderer.domElement.style.height = '100%';
      composer.setSize(w, h);
      bloom.resolution.set(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
      const polar = 0.86;
      const needV = 11.4;
      const needH = 13.2 / camera.aspect;
      const d = Math.max(needV, needH) / tanHalf;
      home.pos.set(home.target.x, home.target.y + Math.cos(polar) * d, home.target.z + Math.sin(polar) * d);
      (scene.fog as THREE.Fog).near = d * 1.5;
      (scene.fog as THREE.Fog).far = d * 3.6;
    };
    fit();
    camera.position.copy(home.pos);
    controls.target.copy(home.target);
    controls.update();

    const ro = new ResizeObserver(() => {
      const before = camera.position.distanceTo(controls.target);
      const wasHome = Math.abs(before - home.pos.distanceTo(home.target)) < 0.5;
      fit();
      if (wasHome) {
        camera.position.copy(home.pos);
        controls.target.copy(home.target);
      }
    });
    ro.observe(host);
    const io = new IntersectionObserver(([e]) => (visible = e.isIntersecting));
    io.observe(host);

    let lastInteract = 0;
    controls.addEventListener('start', () => {
      lastInteract = performance.now();
      controls.autoRotate = false;
    });
    controls.addEventListener('end', () => (lastInteract = performance.now()));

    const v = new THREE.Vector3();
    const clock = new THREE.Clock();
    let zoomFlag = false;
    let oceanTex: THREE.Texture | null = null;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      if (!visible || document.hidden) return;
      const dt = clock.getDelta();
      const ctx = ctxRef.current;
      const t = clock.elapsedTime * (reduced ? 0.35 : 1);
      if (oceanTex && !reduced) {
        oceanTex.offset.x = t * 0.012;
        oceanTex.offset.y = t * 0.007;
      }
      if (ctx) {
        for (const m of ctx.timed) m.uniforms.uTime.value = t;
        for (const s of ctx.spinners) s.rotation.y += dt * 0.6;
      }
      controls.autoRotate = !reduced && autoOrbitRef.current && performance.now() - lastInteract > 4000;
      controls.update();
      composer.render();
      // Project HTML labels.
      if (ctx) {
        const w = host.clientWidth;
        const h = host.clientHeight;
        const dist = camera.position.distanceTo(controls.target);
        const close = dist < 34;
        if (close !== zoomFlag) {
          zoomFlag = close;
          setZoomedIn(close);
        }
        for (const [id, p] of ctx.labels) {
          const el = labelEls.current.get(id);
          if (!el) continue;
          v.copy(p).project(camera);
          const off = v.z > 1 || v.x < -1.1 || v.x > 1.1 || v.y < -1.1 || v.y > 1.1;
          if (off) {
            el.style.opacity = '0';
            continue;
          }
          el.style.opacity = '';
          el.style.transform = `translate(${((v.x + 1) / 2) * w}px, ${((1 - v.y) / 2) * h}px)`;
        }
      }
    };

    const onFs = () => setFullscreen(document.fullscreenElement === sectionRef.current);
    document.addEventListener('fullscreenchange', onFs);

    // Build heavy terrain after first paint so the loader shows.
    const timer = window.setTimeout(() => {
      if (disposed) return;
      try {
        const terrain = buildTerrainData();
        scene.add(buildTerrainMesh(terrain));
        scene.add(buildCityClusters(terrain));
        // Animated ocean around the subcontinent: wave normal map scrolling under the sun.
        const wc = document.createElement('canvas');
        wc.width = wc.height = 256;
        const wctx = wc.getContext('2d');
        if (wctx) {
          const img = wctx.createImageData(256, 256);
          for (let y = 0; y < 256; y++)
            for (let x = 0; x < 256; x++) {
              const a = (x / 256) * Math.PI * 2;
              const b = (y / 256) * Math.PI * 2;
              const nx = Math.sin(a * 3 + Math.sin(b * 2) * 1.3) * 0.5 + Math.sin(a * 7 + b * 5) * 0.18;
              const ny = Math.cos(b * 4 + Math.sin(a * 3) * 1.1) * 0.5 + Math.cos(b * 9 - a * 4) * 0.15;
              const i = (y * 256 + x) * 4;
              img.data[i] = 128 + nx * 90;
              img.data[i + 1] = 128 + ny * 90;
              img.data[i + 2] = 235;
              img.data[i + 3] = 255;
            }
          wctx.putImageData(img, 0, 0);
        }
        const waveTex = new THREE.CanvasTexture(wc);
        waveTex.wrapS = waveTex.wrapT = THREE.RepeatWrapping;
        waveTex.repeat.set(140, 140);
        const ocean = new THREE.Mesh(
          new THREE.PlaneGeometry(320, 320),
          new THREE.MeshStandardMaterial({ color: 0x0b3a63, roughness: 0.62, metalness: 0.05, normalMap: waveTex, normalScale: new THREE.Vector2(0.22, 0.22), emissive: new THREE.Color(0x05192e), emissiveIntensity: 0.5 })
        );
        ocean.rotation.x = -Math.PI / 2;
        ocean.position.y = SEA_Y - 0.006;
        ocean.receiveShadow = true;
        scene.add(ocean);
        oceanTex = waveTex;
        ctxRef.current = {
          renderer,
          scene,
          camera,
          controls,
          composer,
          bloom,
          terrain,
          dyn,
          layers: layerGroups,
          timed: [],
          spinners: [],
          pickables: [],
          labels: new Map(),
          home,
        };
        setReady(true);
      } catch {
        setFailed(true);
      }
    }, 30);
    loop();

    return () => {
      disposed = true;
      window.clearTimeout(timer);
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      document.removeEventListener('fullscreenchange', onFs);
      controls.dispose();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.geometry) m.geometry.dispose();
        const mat = m.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(mat)) mat.forEach((x) => x.dispose());
        else mat?.dispose();
      });
      composer.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      ctxRef.current = null;
    };
  }, []);

  // ---- Network layer (rebuilt when data changes) ----
  useEffect(() => {
    const ctx = ctxRef.current;
    if (!ready || !ctx) return;
    const { terrain, layers: L } = ctx;
    for (const g of Object.values(L)) {
      for (const c of [...g.children]) {
        g.remove(c);
        disposeTree(c);
      }
    }
    ctx.timed = [];
    ctx.spinners = [];
    ctx.pickables = [];
    ctx.labels = new Map();
    const ground = (lat: number, lng: number, lift = 0) => toWorld(lat, lng, heightAt(terrain, lat, lng) + lift);

    const addArc = (
      layer: LayerKey,
      a: { lat: number; lng: number },
      b: { lat: number; lng: number },
      color: string,
      opts: { width?: number; dash?: boolean; speed?: number; lift?: number; pulses?: number; opacity?: number } = {}
    ) => {
      const p0 = ground(a.lat, a.lng, 0.06);
      const p2 = ground(b.lat, b.lng, 0.06);
      const dist = p0.distanceTo(p2);
      if (dist < 0.05) return;
      const mid = p0.clone().add(p2).multiplyScalar(0.5);
      mid.y = Math.max(p0.y, p2.y) + Math.min(2.2, dist * (opts.lift ?? 0.12)) + 0.1;
      const curve = new THREE.QuadraticBezierCurve3(p0, mid, p2);
      const geo = new THREE.TubeGeometry(curve, Math.max(24, Math.round(dist * 8)), opts.width ?? 0.016, 6, false);
      const mat = shader(ARC_FRAG, color, {
        uSpeed: { value: opts.speed ?? 0.35 },
        uOffset: { value: Math.random() },
        uDash: { value: opts.dash ? 1 : 0 },
        uPulses: { value: opts.pulses ?? Math.max(1, Math.round(dist / 6)) },
      });
      mat.uniforms.uOpacity.value = opts.opacity ?? 1;
      ctx.timed.push(mat as unknown as { uniforms: { uTime: { value: number } } });
      L[layer].add(new THREE.Mesh(geo, mat));
    };

    // Bank nodes: HQ prisms + branch beacons.
    const byBank = new Map<string, BankBranch[]>();
    for (const br of branches) byBank.set(br.bankId, [...(byBank.get(br.bankId) ?? []), br]);
    for (const [bankId, list] of byBank) {
      const color = bankColor.get(bankId) ?? '#34D399';
      const hq = list.find((b) => b.isHq)!;
      for (const br of list) {
        const p = ground(br.lat, br.lng);
        if (br.isHq) {
          const prism = new THREE.Mesh(
            new THREE.CylinderGeometry(0.16, 0.2, 0.5, 6),
            new THREE.MeshStandardMaterial({ color, emissive: new THREE.Color(color), emissiveIntensity: 1.4, metalness: 0.4, roughness: 0.3 })
          );
          prism.position.copy(p).add(new THREE.Vector3(0, 0.25, 0));
          prism.castShadow = true;
          L.banks.add(prism);
          ctx.spinners.push(prism);
          const ring = new THREE.Mesh(new THREE.PlaneGeometry(1.4, 1.4), shader(RING_FRAG, color));
          ring.rotation.x = -Math.PI / 2;
          ring.position.copy(p).add(new THREE.Vector3(0, 0.03, 0));
          ctx.timed.push(ring.material as unknown as { uniforms: { uTime: { value: number } } });
          L.banks.add(ring);
          ctx.pickables.push({ obj: prism, pick: { kind: 'bank', id: bankId, branch: br }, layer: 'banks' });
          ctx.labels.set(`bank:${bankId}`, p.clone().add(new THREE.Vector3(0, 0.75, 0)));
        } else {
          const dot = new THREE.Mesh(
            new THREE.SphereGeometry(0.07, 16, 12),
            new THREE.MeshStandardMaterial({ color, emissive: new THREE.Color(color), emissiveIntensity: 2.2 })
          );
          dot.position.copy(p).add(new THREE.Vector3(0, 0.08, 0));
          L.banks.add(dot);
          const hit = new THREE.Mesh(new THREE.SphereGeometry(0.22, 8, 6), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false }));
          hit.position.copy(dot.position);
          L.banks.add(hit);
          ctx.pickables.push({ obj: hit, pick: { kind: 'bank', id: bankId, branch: br }, layer: 'banks' });
          // HQ <-> branch flows in the bank's colour.
          addArc('flow', hq, br, color, { speed: 0.3 + Math.random() * 0.25, pulses: 2 });
        }
      }
      // Branch-to-branch mesh: each branch links to its nearest sibling.
      const sib = list.filter((b) => !b.isHq);
      sib.forEach((b, i) => {
        let best = -1;
        let bd = Infinity;
        sib.forEach((o, j) => {
          if (j === i) return;
          const d = Math.hypot(o.lat - b.lat, o.lng - b.lng);
          if (d < bd) {
            bd = d;
            best = j;
          }
        });
        if (best > i) addArc('flow', b, sib[best], '#FCD34D', { width: 0.014, speed: 0.5, lift: 0.1, opacity: 0.75 });
      });
    }
    // Interbank settlement links between HQs.
    const hqs = branches.filter((b) => b.isHq);
    for (let i = 0; i < hqs.length; i++)
      for (let j = i + 1; j < hqs.length; j++) addArc('flow', hqs[i], hqs[j], '#E0F2FE', { width: 0.026, speed: 0.22, lift: 0.22, pulses: 3 });

    // Risk hotspots (real): ring + beam + core; fraud clusters around critical/high ones.
    for (const h of hotspots) {
      const color = SEV_HEX[h.severity] ?? '#38BDF8';
      const p = ground(h.coords.lat, h.coords.lng);
      const isRisk = h.severity !== 'NORMAL';
      const size = isRisk ? 2.6 : 1.3;
      const ring = new THREE.Mesh(new THREE.PlaneGeometry(size, size), shader(RING_FRAG, color));
      ring.rotation.x = -Math.PI / 2;
      ring.position.copy(p).add(new THREE.Vector3(0, 0.04, 0));
      ctx.timed.push(ring.material as unknown as { uniforms: { uTime: { value: number } } });
      L.hotspots.add(ring);
      if (isRisk) {
        const beamH = 1.6 + Math.min(4, h.activeAlertCount) * 0.35;
        const beamGeo = new THREE.CylinderGeometry(0.05, 0.13, beamH, 20, 1, true);
        beamGeo.translate(0, beamH / 2, 0);
        const beam = new THREE.Mesh(beamGeo, shader(BEAM_FRAG, color));
        beam.position.copy(p);
        ctx.timed.push(beam.material as unknown as { uniforms: { uTime: { value: number } } });
        L.hotspots.add(beam);
      }
      const core = new THREE.Mesh(
        new THREE.SphereGeometry(0.11, 18, 14),
        new THREE.MeshStandardMaterial({ color, emissive: new THREE.Color(color), emissiveIntensity: 2.6 })
      );
      core.position.copy(p).add(new THREE.Vector3(0, 0.12, 0));
      L.hotspots.add(core);
      const hit = new THREE.Mesh(new THREE.SphereGeometry(0.4, 8, 6), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false }));
      hit.position.copy(core.position);
      L.hotspots.add(hit);
      ctx.pickables.push({ obj: hit, pick: { kind: 'hotspot', id: h.id }, layer: 'hotspots' });
      ctx.labels.set(`hot:${h.id}`, p.clone().add(new THREE.Vector3(0, isRisk ? 0.55 : 0.4, 0)));

      if (isRisk && (h.severity === 'CRITICAL' || h.severity === 'HIGH')) {
        const swarm = new THREE.Group();
        swarm.position.copy(p).add(new THREE.Vector3(0, 0.18, 0));
        const n = 10 + h.activeAlertCount * 4;
        for (let k = 0; k < n; k++) {
          const a = (k / n) * Math.PI * 2;
          const r = 0.45 + (k % 3) * 0.16;
          const s = new THREE.Mesh(
            new THREE.SphereGeometry(0.03 + (k % 2) * 0.015, 8, 6),
            new THREE.MeshStandardMaterial({ color, emissive: new THREE.Color(color), emissiveIntensity: 3 })
          );
          s.position.set(Math.cos(a) * r, (k % 4) * 0.05, Math.sin(a) * r);
          swarm.add(s);
        }
        L.clusters.add(swarm);
        ctx.spinners.push(swarm);
        const zone = new THREE.Mesh(new THREE.CircleGeometry(1.05, 6), shader(RING_FRAG, color, {}));
        (zone.material as THREE.ShaderMaterial).uniforms.uOpacity.value = 0.45;
        zone.rotation.x = -Math.PI / 2;
        zone.position.copy(p).add(new THREE.Vector3(0, 0.025, 0));
        ctx.timed.push(zone.material as unknown as { uniforms: { uTime: { value: number } } });
        L.clusters.add(zone);
        // Anomaly trails to the three nearest branches of the same bank (synthetic linkage, dashed).
        branches
          .filter((b) => b.bankId === h.bankId)
          .map((b) => ({ b, d: Math.hypot(b.lat - h.coords.lat, b.lng - h.coords.lng) }))
          .filter((o) => o.d > 0.5)
          .sort((x, y) => x.d - y.d)
          .slice(0, 3)
          .forEach(({ b }) => addArc('trails', h.coords, b, '#FB923C', { dash: true, speed: 0.6, width: 0.018 }));
      }
    }
    // Snapshot risk signal arcs (real): red / amber / cyan / violet-dashed.
    for (const a of arcs) {
      addArc('trails', a.fromCoords, a.toCoords, ARC_HEX[a.severity], {
        dash: a.severity === 'INFERRED' || a.severity === 'BOUNDARY',
        width: a.severity === 'HIGH_RISK' ? 0.04 : 0.026,
        speed: a.severity === 'HIGH_RISK' ? 0.6 : 0.35,
        lift: 0.32,
        pulses: 2,
      });
    }
    // City labels (shown when zoomed in).
    for (const c of NETWORK_CITIES) ctx.labels.set(`city:${c.name}`, ground(c.lat, c.lng, 0.12));
    for (const [k, g] of Object.entries(L)) g.visible = layersRef.current[k as LayerKey];
  }, [ready, branches, hotspots, arcs, bankColor]);

  useEffect(() => {
    const ctx = ctxRef.current;
    if (!ctx) return;
    for (const [k, g] of Object.entries(ctx.layers)) g.visible = layers[k as LayerKey];
  }, [layers, ready]);

  // ---- Picking ----
  const pointer = useRef({ x: 0, y: 0, downX: 0, downY: 0 });
  const raycast = (clientX: number, clientY: number): Pick | null => {
    const ctx = ctxRef.current;
    const host = hostRef.current;
    if (!ctx || !host) return null;
    const r = host.getBoundingClientRect();
    // Screen-space picking: the nearest hub / branch / hotspot within a few pixels of the pointer,
    // so small or distant points stay easy to hover at any zoom level.
    const live = ctx.pickables.filter((p) => layersRef.current[p.layer]);
    const px = clientX - r.left;
    const py = clientY - r.top;
    const wp = new THREE.Vector3();
    let best: Pick | null = null;
    let bestD = Infinity;
    for (const item of live) {
      item.obj.getWorldPosition(wp);
      wp.project(ctx.camera);
      if (wp.z > 1) continue;
      const sx = ((wp.x + 1) / 2) * r.width;
      const sy = ((1 - wp.y) / 2) * r.height;
      const isHq = item.pick.kind === 'bank' && item.pick.branch.isHq;
      const radius = isHq ? 22 : item.pick.kind === 'hotspot' ? 20 : 16;
      const d = Math.hypot(sx - px, sy - py);
      // Prefer HQs and hotspots slightly when overlapping a branch.
      const score = d - (isHq ? 4 : item.pick.kind === 'hotspot' ? 3 : 0);
      if (d <= radius && score < bestD) {
        bestD = score;
        best = item.pick;
      }
    }
    return best;
  };
  const rel = (clientX: number, clientY: number) => {
    const r = sectionRef.current!.getBoundingClientRect();
    return { x: clientX - r.left, y: clientY - r.top };
  };

  const pickKey = (p: Pick | null | undefined) => (p ? (p.kind === 'bank' ? `b:${p.branch.id}` : `h:${p.id}`) : '');

  const onMove = (e: React.PointerEvent) => {
    pointer.current.x = e.clientX;
    pointer.current.y = e.clientY;
    if (e.buttons) return;
    const p = raycast(e.clientX, e.clientY);
    if (pickKey(p) !== pickKey(hover?.pick)) setHover(p ? { pick: p, ...rel(e.clientX, e.clientY) } : null);
    if (hostRef.current) hostRef.current.style.cursor = p ? 'pointer' : 'grab';
  };
  const onDown = (e: React.PointerEvent) => {
    pointer.current.downX = e.clientX;
    pointer.current.downY = e.clientY;
  };
  const onUp = (e: React.PointerEvent) => {
    if (Math.hypot(e.clientX - pointer.current.downX, e.clientY - pointer.current.downY) > 5) return;
    const p = raycast(e.clientX, e.clientY);
    if (!p) {
      setSelected(null);
      return;
    }
    setSelected({ pick: p, ...rel(e.clientX, e.clientY) });
    if (p.kind === 'hotspot') {
      const h = hotspots.find((x) => x.id === p.id);
      if (h) onSelectHotspot(h);
    } else {
      onSelectBankScope(p.id as BankScope);
    }
    focusOn(p);
  };

  const focusOn = (p: Pick) => {
    const ctx = ctxRef.current;
    if (!ctx) return;
    const ll = p.kind === 'bank' ? p.branch : hotspots.find((h) => h.id === p.id)?.coords;
    if (!ll) return;
    const target = toWorld(ll.lat, ll.lng, 0);
    const offset = ctx.camera.position.clone().sub(ctx.controls.target).setLength(16);
    animateCamera(target, target.clone().add(offset));
  };
  const animateCamera = (target: THREE.Vector3, pos: THREE.Vector3) => {
    const ctx = ctxRef.current;
    if (!ctx) return;
    const t0 = ctx.controls.target.clone();
    const p0 = ctx.camera.position.clone();
    const start = performance.now();
    const step = () => {
      const k = Math.min(1, (performance.now() - start) / 900);
      const e = 1 - Math.pow(1 - k, 3);
      ctx.controls.target.lerpVectors(t0, target, e);
      ctx.camera.position.lerpVectors(p0, pos, e);
      if (k < 1) requestAnimationFrame(step);
    };
    step();
  };
  const recenter = () => {
    const ctx = ctxRef.current;
    if (ctx) animateCamera(ctx.home.target.clone(), ctx.home.pos.clone());
    setSelected(null);
  };
  const toggleFullscreen = () => {
    const el = sectionRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen?.();
  };

  const selHot = selected?.pick.kind === 'hotspot' ? hotspots.find((h) => h.id === (selected.pick as { id: string }).id) ?? null : null;
  const selBank = selected?.pick.kind === 'bank' ? selected.pick : null;
  const hovHot = hover?.pick.kind === 'hotspot' ? hotspots.find((h) => h.id === (hover.pick as { id: string }).id) ?? null : null;
  const hovBank = hover?.pick.kind === 'bank' ? hover.pick : null;
  const bankById = (id: string) => banks.find((b) => b.id === id);
  const bankStats = (id: string) => {
    const openCaseIds = new Set(snapshot.cases.filter((c) => c.tenantId === id && c.status !== 'CLOSED' && c.status !== 'RESOLVED').map((c) => c.id));
    return {
      today: net.perBank.find((p) => p.bankId === id)?.today ?? 0,
      scored: bankById(id)?.transactionCount ?? 0,
      flagged: bankById(id)?.flaggedCount ?? 0,
      alerts: snapshot.alerts.filter((a) => a.tenantId === id && openCaseIds.has(a.caseId)).length,
      cases: openCaseIds.size,
      pending: snapshot.actions.filter((a) => a.tenantId === id && (a.status === 'APPROVAL_REQUIRED' || a.status === 'PROPOSED')).length,
    };
  };

  const labelRef = (id: string) => (el: HTMLElement | null) => {
    if (el) labelEls.current.set(id, el);
    else labelEls.current.delete(id);
  };

  return (
    <section
      ref={sectionRef}
      aria-label="Real-time fraud intelligence map of India"
      data-testid="india-live-map"
      className="relative h-full min-h-[320px] rounded-2xl overflow-hidden border border-[#1d2b3f] bg-[#0a1422] shadow-[0_10px_30px_-12px_rgba(10,20,34,0.6)] select-none"
    >
      <div
        ref={hostRef}
        className="absolute inset-0 cursor-grab active:cursor-grabbing touch-none"
        onPointerMove={onMove}
        onPointerDown={onDown}
        onPointerUp={onUp}
        onPointerLeave={() => setHover(null)}
      />

      {/* Projected labels */}
      <div className="absolute inset-0 pointer-events-none overflow-hidden">
        {hotspots.map((h) => (
          <div key={h.id} ref={labelRef(`hot:${h.id}`)} className="absolute left-0 top-0 transition-opacity duration-200" style={{ opacity: 0, display: layers.hotspots ? undefined : 'none' }}>
            <span
              className={`block -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-md px-1.5 py-0.5 text-[10px] font-semibold text-white shadow-lg backdrop-blur ${
                selectedHotspotId === h.id ? 'ring-1 ring-white/70' : ''
              }`}
              style={{ background: `${SEV_HEX[h.severity]}cc` }}
            >
              {h.isInstitutionHub ? h.bankShortName : h.locationLabel.replace(/\s*\(Synthetic.*?\)/, '')}
              {h.activeAlertCount > 0 && <span className="ml-1 font-mono">{h.activeAlertCount}</span>}
            </span>
          </div>
        ))}
        {banks.map((b) => (
          <div key={b.id} ref={labelRef(`bank:${b.id}`)} className="absolute left-0 top-0" style={{ opacity: 0, display: layers.banks ? undefined : 'none' }}>
            <span className="block -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-full border border-white/25 bg-[#0b1626]/80 px-2 py-0.5 text-[10px] font-semibold text-white backdrop-blur">
              <span className="mr-1 inline-block h-1.5 w-1.5 rounded-full align-middle" style={{ background: bankColor.get(b.id) }} />
              {b.shortName} HQ
            </span>
          </div>
        ))}
        {NETWORK_CITIES.map((c) => (
          <div key={c.name} ref={labelRef(`city:${c.name}`)} className="absolute left-0 top-0" style={{ opacity: 0, display: zoomedIn ? undefined : 'none' }}>
            <span className="block -translate-x-1/2 translate-y-1 whitespace-nowrap text-[10px] font-semibold tracking-wide text-white/90 [text-shadow:0_1px_3px_rgba(0,0,0,0.95)]">
              {c.name}
            </span>
          </div>
        ))}
      </div>

      {/* Loader */}
      {!ready && !failed && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[radial-gradient(ellipse_at_center,#13253d_0%,#0a1422_70%)]">
          <div className="relative h-14 w-14">
            <span className="absolute inset-0 rounded-full border-2 border-[#38BDF8]/20" />
            <span className="absolute inset-0 rounded-full border-2 border-transparent border-t-[#38BDF8] animate-spin" />
            <span className="absolute inset-3 rounded-full border-2 border-transparent border-b-[#34D399] animate-spin [animation-duration:1.6s] [animation-direction:reverse]" />
          </div>
          <p className="text-[11px] font-medium tracking-wide text-[#94A3B8]">Building 3D terrain and bank network…</p>
        </div>
      )}
      {failed && (
        <div className="absolute inset-0 flex items-center justify-center text-[12px] text-[#CBD5E1]">3D map needs WebGL, which is unavailable in this browser.</div>
      )}

      {/* Title + layer list */}
      <div className="absolute top-3 left-3 max-w-[60%] pointer-events-none">
        <h2 className="text-[14px] font-semibold text-white [text-shadow:0_1px_6px_rgba(0,0,0,0.7)]">Real-time Fraud Intelligence Map</h2>
        <p className="text-[10.5px] text-[#CBD5E1] [text-shadow:0_1px_4px_rgba(0,0,0,0.8)]">
          India · {bankScope === 'ALL_AUTHORIZED' && banks.length > 1 ? 'Multi-tenant network' : `${banks[0]?.name ?? 'Bank'} only`} · <span className="text-[#FCD34D]">{SYNTHETIC_LABEL} branches & flows</span>
        </p>
        <div className="mt-1 flex flex-wrap gap-1" data-testid="map-selected-banks">
          <span className="text-[10px] font-semibold uppercase tracking-wide text-[#94A3B8] [text-shadow:0_1px_4px_rgba(0,0,0,0.8)]">Showing</span>
          {banks.map((b) => (
            <span key={b.id} className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-[#0b1626]/70 px-1.5 py-px text-[10px] font-semibold text-white backdrop-blur">
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: bankColor.get(b.id) }} />
              {b.shortName}
            </span>
          ))}
        </div>
        {showLayers && (
          <div className="mt-2 inline-flex flex-col gap-0.5 rounded-xl border border-white/10 bg-[#0b1626]/70 p-1.5 backdrop-blur-md pointer-events-auto">
            {LAYERS.map(({ k, l }) => (
              <label key={k} className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-0.5 text-[11px] text-[#E2E8F0] hover:bg-white/10">
                <input type="checkbox" checked={layers[k]} onChange={() => setLayers((s) => ({ ...s, [k]: !s[k] }))} className="h-3.5 w-3.5 accent-[#1769E0]" />
                {l}
              </label>
            ))}
          </div>
        )}
      </div>

      {/* Controls */}
      <div className="absolute top-3 right-3 flex flex-col items-end gap-1.5">
        <div className="flex gap-1">
          {[
            { l: 'Recenter on India', i: <Crosshair className="h-4 w-4" />, f: recenter, on: false },
            { l: showLayers ? 'Hide layers' : 'Show layers', i: <Layers className="h-4 w-4" />, f: () => setShowLayers((s) => !s), on: showLayers },
            { l: autoOrbit ? 'Stop auto-orbit' : 'Start auto-orbit', i: <Orbit className="h-4 w-4" />, f: () => setAutoOrbit((s) => !s), on: autoOrbit },
            { l: fullscreen ? 'Exit full screen' : 'Full screen', i: fullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />, f: toggleFullscreen, on: false },
          ].map((b) => (
            <button
              key={b.l}
              type="button"
              title={b.l}
              aria-label={b.l}
              aria-pressed={b.on || undefined}
              onClick={b.f}
              className={`grid h-8 w-8 place-items-center rounded-lg border backdrop-blur-md transition-colors ${
                b.on ? 'border-[#3B82F6]/60 bg-[#1769E0]/70 text-white' : 'border-white/10 bg-[#0b1626]/70 text-[#E2E8F0] hover:bg-white/15'
              }`}
            >
              {b.i}
            </button>
          ))}
        </div>
        {snapshot.authorizedBanks.length > 1 && (
          <div className="flex flex-col gap-1">
            {[{ id: 'ALL_AUTHORIZED' as BankScope, label: `All ${snapshot.authorizedBanks.length} banks` }, ...snapshot.authorizedBanks.map((id) => ({ id: id as BankScope, label: SHORT_NAME[id] ?? id }))].map((o) => (
              <button
                key={o.id}
                type="button"
                aria-pressed={bankScope === o.id}
                onClick={() => onSelectBankScope(o.id)}
                className={`rounded-lg border px-2.5 py-1 text-right text-[11px] font-semibold backdrop-blur-md ${
                  bankScope === o.id ? 'border-[#3B82F6]/60 bg-[#1769E0]/80 text-white' : 'border-white/10 bg-[#0b1626]/70 text-[#E2E8F0] hover:bg-white/15'
                }`}
              >
                {o.id !== 'ALL_AUTHORIZED' && <span className="mr-1 inline-block h-1.5 w-1.5 rounded-full align-middle" style={{ background: bankColorOf(o.id) }} />}
                {o.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Bank network panel */}
      <div className={`absolute bottom-3 left-3 z-10 rounded-xl border border-white/10 bg-[#0b1626]/80 p-2.5 backdrop-blur-md transition-[width] ${showAllBanks || fullscreen ? 'w-[380px]' : 'w-[240px]'}`}>
        <div className="mb-1 flex items-center justify-between text-[11.5px] font-semibold text-white">
          <span>Bank Network ({banks.length})</span>
          <button type="button" data-testid="map-view-all" onClick={() => setShowAllBanks((v) => !v)} className="rounded-md px-1.5 py-0.5 text-[10px] font-semibold text-[#93C5FD] hover:bg-white/10">
            {showAllBanks ? 'Less' : 'View all'}
          </button>
        </div>
        {(showAllBanks || fullscreen) && (
          <div className="mb-1.5 space-y-1.5">
            {banks.map((b) => {
              const st = bankStats(b.id);
              return (
                <div key={b.id} className="rounded-lg border border-white/10 bg-white/5 px-2 py-1.5 text-[10.5px] text-[#CBD5E1]">
                  <div className="mb-0.5 flex items-center gap-1.5 text-[11px] font-semibold text-white">
                    <span className="h-2 w-2 rounded-full" style={{ background: bankColor.get(b.id) }} />
                    {b.name}
                    <span className="ml-auto text-[9.5px] font-medium text-[#94A3B8]">{b.syntheticHubCity.replace(/\s*\(Synthetic.*?\)/, '')} HQ · {branches.filter((x) => x.bankId === b.id).length} branches</span>
                  </div>
                  <div className="grid grid-cols-3 gap-x-2 font-mono">
                    <span>txns <b className="text-white">{st.scored.toLocaleString('en-IN')}</b></span>
                    <span>flagged <b className="text-[#FCA5A5]">{st.flagged}</b></span>
                    <span>alerts <b className="text-[#FCA5A5]">{st.alerts}</b></span>
                    <span>cases <b className="text-white">{st.cases}</b></span>
                    <span className="col-span-2">holds awaiting 4-eyes <b className="text-[#FCD34D]">{st.pending}</b></span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div className="mb-0.5 text-[9.5px] font-medium text-[#FCD34D]">Today · synthetic replay</div>
        {banks.map((b) => {
          const row = net.perBank.find((p) => p.bankId === b.id);
          return (
            <button
              key={b.id}
              type="button"
              onClick={() => onSelectBankScope(b.id as BankScope)}
              className="flex w-full items-center gap-2 rounded-md px-1 py-0.5 text-left text-[11px] text-[#E2E8F0] hover:bg-white/10"
            >
              <span className="relative inline-flex h-2 w-2">
                <span className="absolute inset-0 animate-ping rounded-full opacity-60" style={{ background: bankColor.get(b.id) }} />
                <span className="relative h-2 w-2 rounded-full" style={{ background: bankColor.get(b.id) }} />
              </span>
              <span className="flex-1 truncate">{b.name}</span>
              <span className="font-mono tabular-nums">{(row?.today ?? 0).toLocaleString('en-IN')}</span>
              <span className={`w-12 text-right font-mono text-[10px] ${(row?.deltaPct ?? 0) >= 0 ? 'text-[#34D399]' : 'text-[#FCA5A5]'}`}>
                {(row?.deltaPct ?? 0) >= 0 ? '▲' : '▼'}
                {Math.abs(row?.deltaPct ?? 0).toFixed(1)}%
              </span>
            </button>
          );
        })}
      </div>

      {/* Live network activity */}
      <div className="absolute bottom-3 right-3 w-[200px] rounded-xl border border-white/10 bg-[#0b1626]/75 p-2.5 backdrop-blur-md">
        <div className="mb-1 flex items-center gap-1.5 text-[11.5px] font-semibold text-white">
          <span className="flex h-3 items-end gap-[2px]" aria-hidden="true">
            {[0, 1, 2, 3].map((i) => (
              <span key={i} className="w-[3px] animate-pulse rounded-sm bg-[#38BDF8]" style={{ height: `${5 + i * 2}px`, animationDelay: `${i * 0.15}s` }} />
            ))}
          </span>
          Live Network Activity
        </div>
        {[
          ['#38BDF8', 'Txn / sec', net.txPerSec.toFixed(1), 'synthetic'],
          ['#FF3B4E', 'Anomalies today', net.anomaliesToday.toLocaleString('en-IN'), 'synthetic'],
          ['#FB923C', 'Risk nodes', String(riskNodes), 'workspace'],
          ['#FBBF24', 'Active banks', String(banks.length), 'workspace'],
        ].map(([c, k, val, src]) => (
          <div key={k} className="flex items-center gap-2 py-[1px] text-[11px] text-[#E2E8F0]" title={src === 'synthetic' ? 'Synthetic replay' : 'From the workspace snapshot'}>
            <span className="h-2 w-2 rounded-full" style={{ background: c }} />
            <span className="flex-1">{k}</span>
            <span className="font-mono font-semibold tabular-nums text-white">{val}</span>
          </div>
        ))}
      </div>

      {/* Hover tooltip */}
      {hover && !selected && (
        <div className="pointer-events-none absolute z-10 rounded-lg border border-white/15 bg-[#0b1626]/90 px-2.5 py-1.5 text-[11px] text-white shadow-xl backdrop-blur" style={{ left: Math.min(hover.x + 14, (sectionRef.current?.clientWidth ?? 600) - 220), top: hover.y + 12 }}>
          {hovHot && (
            <>
              <div className="font-semibold">{hovHot.locationLabel}</div>
              <div className="text-[#CBD5E1]">
                {hovHot.bankName} · <span style={{ color: SEV_HEX[hovHot.severity] }}>{hovHot.severity}</span> · {hovHot.activeAlertCount} alerts
              </div>
              <div className="text-[10px] text-[#94A3B8]">Click to open actions</div>
            </>
          )}
          {hovBank && (() => {
            const st = bankStats(hovBank.id);
            return (
              <>
                <div className="flex items-center gap-1.5 font-semibold">
                  <span className="h-2 w-2 rounded-full" style={{ background: bankColor.get(hovBank.id) }} />
                  {bankById(hovBank.id)?.name} · {hovBank.branch.isHq ? 'HQ' : 'Branch'} · {hovBank.branch.city}
                </div>
                <div className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[10.5px] text-[#CBD5E1]">
                  <span>Today (synthetic)</span><span className="text-right font-mono text-white">{st.today.toLocaleString('en-IN')}</span>
                  <span>Scored txns</span><span className="text-right font-mono text-white">{st.scored.toLocaleString('en-IN')}</span>
                  <span>Flagged</span><span className="text-right font-mono text-[#FCA5A5]">{st.flagged}</span>
                  <span>Open alerts</span><span className="text-right font-mono text-[#FCA5A5]">{st.alerts}</span>
                  <span>Open cases</span><span className="text-right font-mono text-white">{st.cases}</span>
                  <span>Holds awaiting 4-eyes</span><span className="text-right font-mono text-[#FCD34D]">{st.pending}</span>
                </div>
                <div className="mt-1 text-[10px] text-[#94A3B8]">{hovBank.branch.isHq ? 'Click to show only this bank' : 'Synthetic branch location'}</div>
              </>
            );
          })()}
        </div>
      )}

      {/* Selection popover */}
      {selected && (selHot || selBank) && (
        <div
          role="dialog"
          aria-label="Map selection"
          className="absolute z-20 w-[270px] rounded-xl border border-[#E2EAF4] bg-white p-3 text-xs shadow-2xl"
          style={{
            left: Math.max(8, Math.min(selected.x + 16, (sectionRef.current?.clientWidth ?? 600) - 280)),
            top: Math.max(8, Math.min(selected.y - 40, (sectionRef.current?.clientHeight ?? 400) - 190)),
          }}
        >
          <button type="button" aria-label="Close" onClick={() => setSelected(null)} className="absolute right-2 top-2 rounded p-1 text-[#64748B] hover:bg-[#F4F7FC]">
            <X className="h-3.5 w-3.5" />
          </button>
          {selHot && (
            <>
              <div className="pr-6 text-[13px] font-semibold text-[#102B50]">{selHot.locationLabel}</div>
              <div className="text-[11px] text-[#64748B]">{selHot.bankName}</div>
              <div className="mt-1.5 flex items-center gap-2 font-mono text-[10.5px]">
                <span className="rounded px-1.5 py-0.5 font-semibold text-white" style={{ background: SEV_HEX[selHot.severity] }}>
                  {selHot.severity}
                </span>
                <span className="text-[#102B50]">{selHot.activeAlertCount} alerts</span>
              </div>
              <p className="mt-1.5 line-clamp-3 text-[11px] text-[#334155]">{selHot.latestActivitySummary}</p>
              {selHot.relatedCaseId && onOpenCase ? (
                <div className="mt-2 grid grid-cols-2 gap-1.5">
                  <button type="button" onClick={() => onOpenCase(selHot.relatedCaseId!)} className="inline-flex items-center justify-center gap-1 rounded-lg bg-[#1769E0] px-2 py-1.5 text-[11px] font-semibold text-white hover:bg-[#1358BF]">
                    <FileSearch className="h-3.5 w-3.5" /> Investigate
                  </button>
                  <button type="button" onClick={() => onOpenCase(selHot.relatedCaseId!, 'case-observatory')} className="inline-flex items-center justify-center gap-1 rounded-lg border border-[#D4E3FA] bg-[#EFF5FF] px-2 py-1.5 text-[11px] font-semibold text-[#1769E0]">
                    <FolderKanban className="h-3.5 w-3.5" /> Case summary
                  </button>
                </div>
              ) : (
                <p className="mt-2 text-[10.5px] text-[#64748B]">No case linked to this location.</p>
              )}
            </>
          )}
          {selBank && (
            <>
              <div className="flex items-center gap-1.5 pr-6 text-[13px] font-semibold text-[#102B50]">
                <Building2 className="h-4 w-4" style={{ color: bankColor.get(selBank.id) }} />
                {bankById(selBank.id)?.name}
              </div>
              <div className="text-[11px] text-[#64748B]">
                {selBank.branch.isHq ? 'Headquarters' : 'Branch'} · {selBank.branch.city} <span className="text-[#A16207]">(synthetic location)</span>
              </div>
              <div className="mt-2 grid grid-cols-3 gap-1.5 text-center">
                {[
                  ['Branches', String(branches.filter((b) => b.bankId === selBank.id).length)],
                  ['Scored txns', (bankById(selBank.id)?.transactionCount ?? 0).toLocaleString('en-IN')],
                  ['Flagged', String(bankById(selBank.id)?.flaggedCount ?? 0)],
                ].map(([k, val]) => (
                  <div key={k} className="rounded-lg border border-[#E2EAF4] bg-[#F8FBFF] px-1 py-1">
                    <div className="font-mono text-[12px] font-semibold text-[#102B50]">{val}</div>
                    <div className="text-[9.5px] text-[#64748B]">{k}</div>
                  </div>
                ))}
              </div>
              <p className="mt-1.5 text-[10.5px] text-[#64748B]">Bank scope switched to {bankById(selBank.id)?.shortName}.</p>
            </>
          )}
        </div>
      )}
    </section>
  );
}
