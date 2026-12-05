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
  if (sev === 'CRITICAL' || sev === 'HIGH') return 0xe53945;
  if (sev === 'MEDIUM') return 0xe5a12b;
  if (sev === 'LOW') return 0x11a6c7;
  return 0x1769e0;
}

function severityBadgeClasses(sev: Severity | 'NORMAL'): string {
  if (sev === 'CRITICAL' || sev === 'HIGH') {
    return 'bg-[#FEF2F3] text-[#E53945] border-[#FAD1D5]';
  }
  if (sev === 'MEDIUM') {
    return 'bg-[#FFF8EB] text-[#B45309] border-[#F5DAA6]';
  }
  if (sev === 'LOW') {
    return 'bg-[#ECFEFF] text-[#0E7490] border-[#A5F3FC]';
  }
  return 'bg-[#ECFDF5] text-[#10A66A] border-[#B7EBCD]';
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
  grad.addColorStop(0, '#D8E7FA');
  grad.addColorStop(0.5, '#E4EFFC');
  grad.addColorStop(1, '#D5E5F8');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Subtle lat/lng graticule lines
  ctx.strokeStyle = 'rgba(23, 105, 224, 0.09)';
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
    ctx.fillStyle = isIndia ? '#FFFFFF' : '#F8FBFF';
    ctx.fill();
    ctx.strokeStyle = isIndia ? '#1769E0' : '#9BB7DC';
    ctx.lineWidth = isIndia ? 2.2 : 1.1;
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

/** Builds extruded 3D South Asia & India terrain group from Natural Earth 50m GeoJSON. */
function buildRaisedIndiaTerrainGroup(): THREE.Group {
  const group = new THREE.Group();

  // Cartographic sea plane + graticule grid
  const seaGeo = new THREE.PlaneGeometry(68, 60);
  const seaMat = new THREE.MeshStandardMaterial({
    color: 0xe8f1fc,
    roughness: 0.85,
    metalness: 0.02,
  });
  const seaMesh = new THREE.Mesh(seaGeo, seaMat);
  seaMesh.rotation.x = -Math.PI / 2;
  seaMesh.position.y = -0.04;
  group.add(seaMesh);

  const gridPts: THREE.Vector3[] = [];
  for (let lng = 60; lng <= 102; lng += 4) {
    const a = latLngToTerrain3D(4, lng, 0.01);
    const b = latLngToTerrain3D(39, lng, 0.01);
    gridPts.push(a, b);
  }
  for (let lat = 6; lat <= 38; lat += 4) {
    const a = latLngToTerrain3D(lat, 60, 0.01);
    const b = latLngToTerrain3D(lat, 102, 0.01);
    gridPts.push(a, b);
  }
  const gridGeo = new THREE.BufferGeometry().setFromPoints(gridPts);
  const gridLines = new THREE.LineSegments(
    gridGeo,
    new THREE.LineBasicMaterial({ color: 0xd0e0f4, transparent: true, opacity: 0.7 })
  );
  group.add(gridLines);

  const indiaTopMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.48,
    metalness: 0.04,
  });
  const indiaSideMat = new THREE.MeshStandardMaterial({
    color: 0xb9d0ee,
    roughness: 0.6,
    metalness: 0.06,
  });
  const neighborTopMat = new THREE.MeshStandardMaterial({
    color: 0xf2f6fc,
    roughness: 0.65,
    metalness: 0.02,
  });
  const neighborSideMat = new THREE.MeshStandardMaterial({
    color: 0xd6e3f3,
    roughness: 0.7,
    metalness: 0.02,
  });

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

  for (const feat of features) {
    const isIndia = String(feat.id) === '356' || feat.properties?.name === 'India';
    const polys: GeoPolygonCoords[] =
      feat.geometry.type === 'Polygon'
        ? [feat.geometry.coordinates as GeoPolygonCoords]
        : (feat.geometry.coordinates as GeoPolygonCoords[]);

    const depth = isIndia ? 0.68 : 0.24;
    for (const poly of polys) {
      const outer = ringToShape(poly[0]);
      if (!outer) continue;
      const extrudeGeo = new THREE.ExtrudeGeometry(outer, {
        depth,
        bevelEnabled: true,
        bevelThickness: isIndia ? 0.08 : 0.03,
        bevelSize: isIndia ? 0.06 : 0.03,
        bevelSegments: 2,
        curveSegments: 4,
      });
      // Rotate from XY (where +Y is North and +Z is extrude) so +Y becomes Up and -Z becomes North
      extrudeGeo.rotateX(-Math.PI / 2);

      const mesh = new THREE.Mesh(
        extrudeGeo,
        isIndia ? [indiaTopMat, indiaSideMat] : [neighborTopMat, neighborSideMat]
      );
      group.add(mesh);

      // Crisp vector border atop the raised 3D slab
      const borderPts = poly[0].map(([lng, lat]) =>
        latLngToTerrain3D(lat, lng, isIndia ? 0.77 : 0.28)
      );
      const borderGeo = new THREE.BufferGeometry().setFromPoints(borderPts);
      const borderLine = new THREE.Line(
        borderGeo,
        new THREE.LineBasicMaterial({
          color: isIndia ? 0x6b96ce : 0xc2d3ea,
          transparent: true,
          opacity: isIndia ? 0.95 : 0.7,
        })
      );
      group.add(borderLine);
    }
  }

  return group;
}

/** Builds the 3D Interactive Earth Globe group with raised spherical coastlines & rim glow. */
function buildGlobe3DGroup(): THREE.Group {
  const group = new THREE.Group();

  const globeGeo = new THREE.SphereGeometry(GLOBE_RADIUS, 72, 72);
  const globeMat = new THREE.MeshStandardMaterial({
    map: getLightBankingGlobeTexture(),
    roughness: 0.62,
    metalness: 0.04,
  });
  const globeMesh = new THREE.Mesh(globeGeo, globeMat);
  group.add(globeMesh);

  // Subtle translucent atmospheric rim halo
  const haloGeo = new THREE.SphereGeometry(GLOBE_RADIUS * 1.045, 48, 48);
  const haloMat = new THREE.MeshBasicMaterial({
    color: 0x93c5fd,
    transparent: true,
    opacity: 0.16,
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
          new THREE.LineBasicMaterial({ color: 0x1769e0, transparent: true, opacity: 0.85 })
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

      // Default 3D Raised India perspective
      return {
        pos: new THREE.Vector3(0.8, 25.5, 22.8),
        lookAt: new THREE.Vector3(0.4, 0.3, 1.4),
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
        alpha: true,
        powerPreference: 'high-performance',
      });
    } catch {
      setWebglReady(false);
      return;
    }

    setWebglReady(true);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.display = 'block';
    container.innerHTML = '';
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(viewMode === 'global' ? 0xeaf2fc : 0xe8f1fc);

    const w = Math.max(300, container.clientWidth);
    const h = Math.max(260, container.clientHeight);
    renderer.setSize(w, h, false);

    const camera = new THREE.PerspectiveCamera(40, w / h, 0.5, 220);
    const initialPreset = computeCameraPreset(viewMode, bankScope);
    camera.position.copy(initialPreset.pos);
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
    };
    controls.addEventListener('start', cancelAutoFlight);

    // Enterprise light-studio 3D illumination
    const hemiLight = new THREE.HemisphereLight(0xffffff, 0xcbdcf4, 1.35);
    scene.add(hemiLight);

    const dirLight = new THREE.DirectionalLight(0xffffff, 1.15);
    dirLight.position.set(18, 34, 22);
    scene.add(dirLight);

    const rimLight = new THREE.DirectionalLight(0x93c5fd, 0.45);
    rimLight.position.set(-22, 16, -18);
    scene.add(rimLight);

    // Add 3D Geographic Base (Globe vs Raised 3D Extruded Terrain)
    const baseGroup =
      viewMode === 'global' ? buildGlobe3DGroup() : buildRaisedIndiaTerrainGroup();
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
          new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.3, metalness: 0.1 })
        );
        markerGroup.add(plinthMesh);

        // Healthy green institution status collar
        const collarGeo = new THREE.RingGeometry(0.54, 0.72, 24);
        collarGeo.rotateX(-Math.PI / 2);
        collarGeo.translate(0, 0.04, 0);
        const collarMesh = new THREE.Mesh(
          collarGeo,
          new THREE.MeshBasicMaterial({
            color: isSelected ? 0x1769e0 : 0x10a66a,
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
            color: hs.activeAlertCount > 0 ? color : 0x1769e0,
            emissive: hs.activeAlertCount > 0 ? color : 0x1769e0,
            emissiveIntensity: isSelected ? 0.35 : 0.18,
            roughness: 0.25,
          })
        );
        markerGroup.add(pillarMesh);

        const crownGeo = new THREE.SphereGeometry(0.24, 16, 16);
        crownGeo.translate(0, height + 0.24, 0);
        const crownMesh = new THREE.Mesh(
          crownGeo,
          new THREE.MeshBasicMaterial({ color: hs.activeAlertCount > 0 ? color : 0x10a66a })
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
            emissiveIntensity: 0.28,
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
          new THREE.MeshBasicMaterial({ color: 0x64748b, side: THREE.DoubleSide })
        )
      );

      const postGeo = new THREE.CylinderGeometry(0.1, 0.1, 1.0, 8);
      postGeo.translate(0, 0.5, 0);
      bGroup.add(
        new THREE.Mesh(postGeo, new THREE.MeshStandardMaterial({ color: 0x64748b }))
      );
      dynamicGroup.add(bGroup);
    }

    // 2. Render Smooth 3D Arched Signal Paths & Animated Pulses
    const arcHex = (sev: RiskSignalArc['severity']): number => {
      if (sev === 'HIGH_RISK') return 0xe53945;
      if (sev === 'REVIEW') return 0xe5a12b;
      if (sev === 'INFERRED') return 0x8064d8;
      if (sev === 'BOUNDARY') return 0x64748b;
      return 0x1769e0;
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
          opacity: 0.85,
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
        const tubeMat = new THREE.MeshStandardMaterial({
          color,
          emissive: color,
          emissiveIntensity: isHighlighted ? 0.35 : 0.18,
          roughness: 0.3,
          transparent: true,
          opacity: 0.9,
        });
        dynamicGroup.add(new THREE.Mesh(tubeGeo, tubeMat));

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
    });
    resizeObserver.observe(container);

    let rafId = 0;
    const clock = new THREE.Clock();
    let frameCounter = 0;

    const animate = () => {
      const elapsed = clock.getElapsedTime();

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

      renderer.render(scene, camera);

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
      className={`vyze-card flex flex-col overflow-hidden bg-white ${
        isFullscreen ? 'fixed inset-3 z-50 shadow-2xl' : 'h-full min-h-0'
      }`}
    >
      {/* Top Map Control Bar */}
      <div className="px-3.5 py-2.5 border-b border-[#E2EAF4] flex flex-wrap items-center justify-between gap-2 bg-white shrink-0">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <h2 className="text-[14.5px] font-semibold text-[#102B50] leading-tight whitespace-nowrap">
            3D Geospatial Risk Command Map
          </h2>
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#F4F7FC] border border-[#E2EAF4] text-[10.5px] font-medium text-[#64748B] whitespace-nowrap">
            <Compass className="w-3 h-3 text-[#1769E0]" aria-hidden="true" />
            Synthetic Locations · 3D WebGL
          </span>
          <span className="hidden sm:inline font-mono text-[10.5px] text-[#10A66A] bg-[#ECFDF5] border border-[#B7EBCD] px-2 py-0.5 rounded-full whitespace-nowrap">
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
              className="hidden md:flex items-center p-0.5 bg-[#F4F7FC] border border-[#E2EAF4] rounded-lg"
            >
              <button
                type="button"
                onClick={() => onSelectBankScope('ALL_AUTHORIZED')}
                className={`px-2 py-0.5 text-[11px] font-medium rounded-md transition-colors ${
                  bankScope === 'ALL_AUTHORIZED'
                    ? 'bg-white text-[#1769E0] shadow-xs font-semibold'
                    : 'text-[#64748B] hover:text-[#102B50]'
                }`}
              >
                All ({snapshot.authorizedBanks.length})
              </button>
              {snapshot.authorizedBanks.map((tid) => {
                const short =
                  tid === 'tenant-velora-demo'
                    ? 'Velora'
                    : tid === 'tenant-northstar-demo'
                      ? 'Northstar'
                      : 'Orbis';
                return (
                  <button
                    key={tid}
                    type="button"
                    onClick={() => onSelectBankScope(tid)}
                    className={`px-2 py-0.5 text-[11px] font-medium rounded-md transition-colors ${
                      bankScope === tid
                        ? 'bg-white text-[#1769E0] shadow-xs font-semibold'
                        : 'text-[#64748B] hover:text-[#102B50]'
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
            className="flex items-center p-0.5 bg-[#F4F7FC] border border-[#E2EAF4] rounded-lg"
          >
            {(
              [
                ['india', 'India'],
                ['global', 'Global'],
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
                    ? 'bg-[#1769E0] text-white'
                    : 'text-[#64748B] hover:text-[#102B50]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Zoom In / Zoom Out / Reset / Fullscreen */}
          <div className="flex items-center bg-[#F4F7FC] border border-[#E2EAF4] rounded-lg p-0.5">
            <button
              type="button"
              onClick={() => handleZoomStep(0.8)}
              aria-label="Zoom in 3D map"
              title="Zoom in"
              className="p-1 text-[#475569] hover:text-[#102B50] rounded"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => handleZoomStep(1.25)}
              aria-label="Zoom out 3D map"
              title="Zoom out"
              className="p-1 text-[#475569] hover:text-[#102B50] rounded"
            >
              <Minus className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={handleResetView}
              aria-label="Reset 3D map view"
              title="Reset / Fit view"
              className="p-1 text-[#475569] hover:text-[#1769E0] rounded"
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="map-fullscreen-toggle"
              onClick={() => setIsFullscreen((f) => !f)}
              aria-label={isFullscreen ? 'Exit fullscreen map' : 'Fullscreen 3D map'}
              title={isFullscreen ? 'Exit Fullscreen (Esc)' : 'Fullscreen'}
              className="p-1 text-[#475569] hover:text-[#1769E0] rounded"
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
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#102B50] hover:bg-[#1769E0] text-white text-xs font-medium"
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
        className="relative flex-1 min-h-[340px] sm:min-h-[400px] lg:min-h-0 bg-[#E8F1FC] overflow-hidden"
      >
        <div
          ref={stageRef}
          data-testid="webgl-3d-stage"
          className="absolute inset-0 w-full h-full"
        />

        {!webglReady && (
          <div className="absolute inset-0 flex items-center justify-center p-6 text-xs text-[#64748B]">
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
                  ? 'bg-white border-[#1769E0] ring-2 ring-[#1769E0]/25'
                  : isHigh
                    ? 'bg-white/95 border-[#F5B7BC] hover:border-[#E53945]'
                    : 'bg-white/95 border-[#D4E1F2] hover:border-[#1769E0]'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  isHigh
                    ? 'bg-[#E53945]'
                    : hotspot.severity === 'MEDIUM'
                      ? 'bg-[#E5A12B]'
                      : hotspot.isInstitutionHub
                        ? 'bg-[#10A66A]'
                        : 'bg-[#1769E0]'
                }`}
              />
              <span className="text-[11px] font-semibold text-[#102B50]">
                {hotspot.isInstitutionHub
                  ? hotspot.bankShortName
                  : hotspot.locationLabel.split('·')[0].trim()}
              </span>
              {hotspot.activeAlertCount > 0 && (
                <span
                  className={`font-mono text-[9.5px] font-semibold px-1 rounded ${
                    isHigh
                      ? 'bg-[#FEF2F3] text-[#E53945]'
                      : 'bg-[#FFF8EB] text-[#B45309]'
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
            className="pointer-events-none absolute top-0 left-0 z-10 px-2 py-0.5 rounded bg-white/90 border border-dashed border-[#94A3B8] font-mono text-[9.5px] font-medium text-[#475569] whitespace-nowrap"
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
            className="pointer-events-none absolute z-20 w-[236px] bg-white/98 border border-[#D4E1F2] rounded-xl p-2.5 shadow-lg text-xs space-y-1.5"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[#102B50] truncate">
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
            <div className="text-[11px] text-[#475569] truncate">
              {hoveredHotspot.hotspot.locationLabel}
            </div>
            <div className="pt-1 border-t border-[#EDF2F9] grid grid-cols-2 gap-1 text-[10.5px] font-mono">
              <div>
                <span className="text-[#64748B] block text-[9.5px]">Active Alerts</span>
                <span className="font-semibold text-[#102B50]">
                  {hoveredHotspot.hotspot.activeAlertCount}
                </span>
              </div>
              <div>
                <span className="text-[#64748B] block text-[9.5px]">Related Case</span>
                <span className="font-semibold text-[#1769E0]">
                  {hoveredHotspot.hotspot.relatedCaseId ?? 'None'}
                </span>
              </div>
            </div>
          </div>
        )}

        {/* Subtle 3D Camera Interaction Hint */}
        <div className="pointer-events-none hidden sm:flex items-center gap-1.5 absolute bottom-2.5 left-3 bg-white/90 border border-[#E2EAF4] rounded-md px-2 py-0.5 text-[10px] text-[#64748B]">
          <span>Drag to rotate 3D · Scroll to zoom · Click hotspot to inspect</span>
        </div>
      </div>

      {/* Concise Risk Semantics Legend Footer */}
      <div className="px-3.5 py-2 border-t border-[#E2EAF4] bg-white flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11px] text-[#64748B] shrink-0">
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#E53945] inline-block" />
            High-Risk Signal
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#E5A12B] inline-block" />
            Review Signal
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#1769E0] inline-block" />
            Institution / Verified Link
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#10A66A] inline-block" />
            Healthy Bank
          </span>
          {isP1 && bankScope === 'ALL_AUTHORIZED' && (
            <span className="inline-flex items-center gap-1.5 text-[#6D52C4]">
              <span className="w-3.5 border-t-2 border-dashed border-[#8064D8] inline-block" />
              Inferred Signal (Not Money Movement)
            </span>
          )}
        </div>
        <span className="font-mono text-[10px] text-[#64748B]">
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
          className="fixed inset-0 z-40 bg-[#102B50]/40 backdrop-blur-xs"
        />
      )}
      {mapCardContent}
    </>
  );
}
