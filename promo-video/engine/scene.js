/**
 * SUIRA (随序 v0.2.91) — Flagship 3D Promotional Film Engine
 * Pure Three.js PBR + GLSL + Motion-Control Cinematography Rig (1920x1080 @ 60fps)
 */
import * as THREE from '../../code-cinema/node_modules/three/build/three.module.js';
import { RoundedBoxGeometry } from '../../code-cinema/node_modules/three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { RoomEnvironment } from '../../code-cinema/node_modules/three/examples/jsm/environments/RoomEnvironment.js';
import { SVGLoader } from '../../code-cinema/node_modules/three/examples/jsm/loaders/SVGLoader.js';
import { EffectComposer } from '../../code-cinema/node_modules/three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from '../../code-cinema/node_modules/three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from '../../code-cinema/node_modules/three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from '../../code-cinema/node_modules/three/examples/jsm/postprocessing/ShaderPass.js';

import {
  BAR, BEAT, TOTAL_DURATION, ACTS, CinemaRig,
  clamp, lerp, smoothstep, smootherstep, easeOutExpo, easeInOutQuart, easeOutBack, getActAt
} from './cinema_camera.js';
import {
  CinemaPostShader,
  createGlassScreenMaterial,
  createCaptureStageMaterial,
  createObsidianFloorMaterial
} from './shaders.js';
import {
  createAltKeyTexture,
  createCaptureSceneTextures,
  createLoupeTexture,
  createDllChipTexture
} from './procedural_textures.js';

// Exact SVG dual-wing paths from assets/brand.svg
const SUIRA_WING_TOP_D = 'M776.310193011 1494.314420967A133.92 133.92 0 0 1 585.793360212 1331.425360212L658.748379468 1129.844382869A234.36 234.36 0 0 1 812.427301227 984.929811656L1620.577414812 745.032776424A100.44 100.44 0 0 1 1743.153531253 876.723526414L1682.339608763 1038.179608763A178.56 178.56 0 0 1 1556.636727215 1148.935090823L822.354340942 1323.936511412A100.44 100.44 0 0 0 776.310193011 1494.314420967Z';
const SUIRA_WING_BOT_D = 'M1383.689806989 1259.685579033A133.92 133.92 0 0 1 1574.206641479 1422.574635115L1501.251621194 1624.155615302A234.36 234.36 0 0 1 1347.572698773 1769.070188344L539.422595374 2008.967220552A100.44 100.44 0 0 1 416.84646926 1877.276472223L477.660390301 1715.820393723A178.56 178.56 0 0 1 603.363267007 1605.064910554L1337.645659058 1430.063488588A100.44 100.44 0 0 0 1383.689806989 1259.685579033Z';

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = e => reject(new Error('Failed loading ' + url));
    img.src = url;
  });
}

function loadTexture(loader, url) {
  return new Promise((resolve, reject) => {
    loader.load(url, tex => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 16;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      resolve(tex);
    }, undefined, () => reject(new Error('Failed texture ' + url)));
  });
}

/**
 * Helper: Build a physical beveled anodized-titanium & sapphire-rimmed 3D Glass Slab
 * displaying a crisp UI texture (with optional live dark↔light morph).
 */
function buildUISlab({ width, height, depth = 0.16, texDark, texLight = null, accent = 0x3b82f6, radius = 0.025 }) {
  const group = new THREE.Group();

  // Machined dark titanium body
  const bodyGeo = new RoundedBoxGeometry(width + 0.14, height + 0.14, depth, 4, 0.08);
  const bodyMat = new THREE.MeshStandardMaterial({
    color: 0x0b101d,
    metalness: 0.85,
    roughness: 0.24
  });
  const body = new THREE.Mesh(bodyGeo, bodyMat);
  body.position.z = -depth * 0.5 - 0.01;
  group.add(body);

  // Subtle backlit edge rim frame
  const rimGeo = new RoundedBoxGeometry(width + 0.18, height + 0.18, depth * 0.42, 4, 0.085);
  const rimMat = new THREE.MeshBasicMaterial({
    color: accent,
    transparent: true,
    opacity: 0.26
  });
  const rim = new THREE.Mesh(rimGeo, rimMat);
  rim.position.z = -depth * 0.55;
  group.add(rim);

  // Front crisp glass UI display
  const mat = createGlassScreenMaterial(texDark, texLight);
  mat.uniforms.uAspect.value = width / height;
  mat.uniforms.uRadius.value = radius;
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(width, height), mat);
  screen.position.z = 0.002;
  group.add(screen);

  // Floor reflection soft glow sprite beneath the slab
  const underGlow = new THREE.Mesh(
    new THREE.PlaneGeometry(width * 1.15, 2.8),
    new THREE.MeshBasicMaterial({
      color: accent,
      transparent: true,
      opacity: 0.10,
      blending: THREE.AdditiveBlending,
      depthWrite: false
    })
  );
  underGlow.rotation.x = -Math.PI / 2;
  underGlow.position.set(0, -height * 0.5 - 0.65, 0);
  group.add(underGlow);

  return { group, screen, mat, rimMat, underGlow };
}

/**
 * Helper: Build a glowing 3D energy ribbon spline connecting two world points
 */
function buildEnergyRibbon(points, color = 0x38bdf8, radius = 0.045) {
  const curve = new THREE.CatmullRomCurve3(points.map(p => new THREE.Vector3(...p)));
  const tubeGeo = new THREE.TubeGeometry(curve, 96, radius, 12, false);
  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uColor: { value: new THREE.Color(color) },
      uHead: { value: -0.2 },
      uTail: { value: -0.6 },
      uOpacity: { value: 1.0 }
    },
    vertexShader: /* glsl */`
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      uniform vec3 uColor;
      uniform float uHead;
      uniform float uTail;
      uniform float uOpacity;
      varying vec2 vUv;
      void main() {
        float x = vUv.x;
        float lead = 1.0 - smoothstep(uHead - 0.03, uHead + 0.02, x);
        float trail = smoothstep(uTail, uHead, x);
        float pulse = exp(-abs(x - uHead) * 28.0) * 1.6;
        float alpha = (lead * trail * 0.85 + pulse) * uOpacity;
        vec3 col = mix(uColor, vec3(0.92, 0.98, 1.0), clamp(pulse, 0.0, 0.85));
        gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
      }
    `
  });
  const mesh = new THREE.Mesh(tubeGeo, mat);
  return { mesh, mat, curve };
}

/**
 * Build exact 3D Extruded SUIRA Dual-Wing Logo from brand.svg paths!
 */
function buildSuira3DEmblem() {
  const root = new THREE.Group();

  // Outer sculpted sapphire-obsidian rounded squircle bezel
  const squircleShape = new THREE.Shape();
  const s = 2.65, r = 0.66;
  squircleShape.moveTo(-s + r, -s);
  squircleShape.lineTo(s - r, -s);
  squircleShape.quadraticCurveTo(s, -s, s, -s + r);
  squircleShape.lineTo(s, s - r);
  squircleShape.quadraticCurveTo(s, s, s - r, s);
  squircleShape.lineTo(-s + r, s);
  squircleShape.quadraticCurveTo(-s, s, -s, s - r);
  squircleShape.lineTo(-s, -s + r);
  squircleShape.quadraticCurveTo(-s, -s, -s + r, -s);

  const badgeGeo = new THREE.ExtrudeGeometry(squircleShape, {
    depth: 0.42,
    bevelEnabled: true,
    bevelSegments: 8,
    steps: 1,
    bevelSize: 0.14,
    bevelThickness: 0.16,
    curveSegments: 24
  });
  badgeGeo.center();

  const badgeMat = new THREE.MeshPhysicalMaterial({
    color: 0x132b6b,
    emissive: 0x0a1c4d,
    emissiveIntensity: 0.55,
    metalness: 0.35,
    roughness: 0.16,
    clearcoat: 1.0,
    clearcoatRoughness: 0.08,
    reflectivity: 1.0
  });
  const badgeMesh = new THREE.Mesh(badgeGeo, badgeMat);
  root.add(badgeMesh);

  // Subtle luminous ice-blue bezel outline
  const borderPoints = squircleShape.getPoints(96).map(p => new THREE.Vector3(p.x * 1.015, p.y * 1.015, 0.25));
  borderPoints.push(borderPoints[0].clone());
  const borderCurve = new THREE.CatmullRomCurve3(borderPoints, true);
  const borderTube = new THREE.Mesh(
    new THREE.TubeGeometry(borderCurve, 128, 0.032, 8, true),
    new THREE.MeshBasicMaterial({ color: 0x93c5fd, transparent: true, opacity: 0.65 })
  );
  root.add(borderTube);

  // Parse the two exact SVG wings via SVGLoader
  const svgLoader = new SVGLoader();
  const buildWingMesh = (pathD, mat, zOff) => {
    const svgStr = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2160 2754"><path d="${pathD}"/></svg>`;
    const parsed = svgLoader.parse(svgStr);
    const g = new THREE.Group();
    for (const p of parsed.paths) {
      const shapes = SVGLoader.createShapes(p);
      for (const sh of shapes) {
        const geo = new THREE.ExtrudeGeometry(sh, {
          depth: 95,
          bevelEnabled: true,
          bevelThickness: 26,
          bevelSize: 22,
          bevelSegments: 5,
          curveSegments: 28
        });
        const m = new THREE.Mesh(geo, mat);
        g.add(m);
      }
    }
    // Transform SVG coordinate space (1080, 1377 center, Y-down) into centered 3D space
    const sc = 0.00285;
    g.scale.set(sc, -sc, sc);
    g.position.set(-1080 * sc, 1377 * sc, zOff);
    return g;
  };

  const wingTopMat = new THREE.MeshPhysicalMaterial({
    color: 0xeef5ff,
    emissive: 0x3b82f6,
    emissiveIntensity: 0.12,
    metalness: 0.12,
    roughness: 0.22,
    clearcoat: 0.85,
    clearcoatRoughness: 0.16
  });
  const wingBotMat = new THREE.MeshPhysicalMaterial({
    color: 0x7dd3fc,
    emissive: 0x0ea5e9,
    emissiveIntensity: 0.18,
    metalness: 0.18,
    roughness: 0.24,
    clearcoat: 0.85,
    clearcoatRoughness: 0.18
  });

  const wingTop = buildWingMesh(SUIRA_WING_TOP_D, wingTopMat, 0.34);
  const wingBot = buildWingMesh(SUIRA_WING_BOT_D, wingBotMat, 0.24);
  root.add(wingBot);
  root.add(wingTop);

  // Soft sapphire halo behind emblem
  const haloCanvas = document.createElement('canvas');
  haloCanvas.width = 512; haloCanvas.height = 512;
  const hctx = haloCanvas.getContext('2d');
  const hg = hctx.createRadialGradient(256, 256, 24, 256, 256, 250);
  hg.addColorStop(0, 'rgba(56, 189, 248, 0.52)');
  hg.addColorStop(0.45, 'rgba(37, 99, 235, 0.22)');
  hg.addColorStop(1, 'rgba(11, 22, 59, 0)');
  hctx.fillStyle = hg;
  hctx.fillRect(0, 0, 512, 512);
  const haloTex = new THREE.CanvasTexture(haloCanvas);
  const halo = new THREE.Mesh(
    new THREE.PlaneGeometry(13.5, 13.5),
    new THREE.MeshBasicMaterial({
      map: haloTex,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false
    })
  );
  halo.position.z = -0.7;
  root.add(halo);

  return { root, badgeMesh, wingTop, wingBot, halo };
}

/**
 * Main Cinema Scene Initializer
 */
export async function initSuiraCinema(canvas, hudUpdateFn) {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
    alpha: false
  });
  renderer.setSize(1920, 1080, false);
  renderer.setPixelRatio(1);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x050811);
  scene.fog = new THREE.FogExp2(0x050811, 0.0115);

  // Real physical studio environment reflections!
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = envTex;
  scene.environmentIntensity = 0.72;

  const camera = new THREE.PerspectiveCamera(36, 1920 / 1080, 0.1, 260);

  // Post-Processing Pipeline: Render -> Subtle Selective Bloom -> Cinema Filmic/Whip Pass
  const composer = new EffectComposer(renderer);
  const renderPass = new RenderPass(scene, camera);
  composer.addPass(renderPass);

  const bloomPass = new UnrealBloomPass(new THREE.Vector2(1920, 1080), 0.18, 0.45, 0.94);
  composer.addPass(bloomPass);

  const cinemaPass = new ShaderPass(CinemaPostShader);
  composer.addPass(cinemaPass);

  // === STUDIO LIGHTING RIG ===
  const ambient = new THREE.AmbientLight(0xbcd3ff, 0.48);
  scene.add(ambient);

  const keyLight = new THREE.DirectionalLight(0xf0f7ff, 1.85);
  keyLight.position.set(12, 18, 16);
  scene.add(keyLight);

  const rimCyan = new THREE.PointLight(0x38bdf8, 18, 42, 1.6);
  rimCyan.position.set(-4, 4, -3);
  scene.add(rimCyan);

  const rimWarm = new THREE.PointLight(0x93c5fd, 10, 34, 1.7);
  rimWarm.position.set(6, -1, 5);
  scene.add(rimWarm);

  const heroSweepLight = new THREE.PointLight(0x60a5fa, 22, 36, 1.6);
  scene.add(heroSweepLight);

  // === LOAD ALL FRESH v0.2.91 UI TEXTURES & LAKE PHOTO ===
  const texLoader = new THREE.TextureLoader();
  const [
    texPanelDark,
    texPanelLight,
    texToolboxDark,
    texToolbar,
    texClipDark,
    texWorkbenchDark,
    texWorkbenchLight,
    texMarkdownDark,
    texAgentsDark,
    texCalendarDark,
    lakeImg
  ] = await Promise.all([
    loadTexture(texLoader, '/promo-video/assets/ui/panel-dark.png'),
    loadTexture(texLoader, '/promo-video/assets/ui/panel-light.png'),
    loadTexture(texLoader, '/promo-video/assets/ui/toolbox-dark.png'),
    loadTexture(texLoader, '/pay-portal/public/shots/toolbar-light.png'),
    loadTexture(texLoader, '/promo-video/assets/ui/clipboard-dark.png'),
    loadTexture(texLoader, '/promo-video/assets/ui/workbench-dark.png'),
    loadTexture(texLoader, '/promo-video/assets/ui/workbench-light.png'),
    loadTexture(texLoader, '/promo-video/assets/ui/markdown-dark.png'),
    loadTexture(texLoader, '/promo-video/assets/ui/agents-dark.png'),
    loadTexture(texLoader, '/promo-video/assets/ui/calendar-dark.png'),
    loadImage('/pay-portal/public/shots/lake.webp')
  ]);

  // === VOLUMETRIC FLOATING GLASS MOTES (SPANNING ENTIRE STUDIO) ===
  const moteCount = 900;
  const motePos = new Float32Array(moteCount * 3);
  const moteCol = new Float32Array(moteCount * 3);
  const c1 = new THREE.Color(0x60a5fa);
  const c2 = new THREE.Color(0x38bdf8);
  const c3 = new THREE.Color(0xf8fafc);
  for (let i = 0; i < moteCount; i++) {
    // Deterministic pseudo-random distribution across all stage zones
    const s1 = Math.sin(i * 12.9898) * 43758.5453;
    const s2 = Math.sin(i * 78.233) * 43758.5453;
    const s3 = Math.sin(i * 39.425) * 43758.5453;
    const rx = s1 - Math.floor(s1);
    const ry = s2 - Math.floor(s2);
    const rz = s3 - Math.floor(s3);
    motePos[i * 3] = (rx - 0.25) * 115;
    motePos[i * 3 + 1] = (ry - 0.45) * 44;
    motePos[i * 3 + 2] = (rz - 0.85) * 130;
    const pick = i % 3 === 0 ? c1 : (i % 3 === 1 ? c2 : c3);
    moteCol[i * 3] = pick.r;
    moteCol[i * 3 + 1] = pick.g;
    moteCol[i * 3 + 2] = pick.b;
  }
  const moteGeo = new THREE.BufferGeometry();
  moteGeo.setAttribute('position', new THREE.BufferAttribute(motePos, 3));
  moteGeo.setAttribute('color', new THREE.BufferAttribute(moteCol, 3));
  const moteMat = new THREE.PointsMaterial({
    size: 0.085,
    vertexColors: true,
    transparent: true,
    opacity: 0.42,
    blending: THREE.AdditiveBlending,
    depthWrite: false
  });
  const motes = new THREE.Points(moteGeo, moteMat);
  scene.add(motes);

  // =========================================================================
  // STAGE 1 (0, 0, 0): SCULPTED 3D FROSTED CRYSTAL `Alt` KEYCAP + STUDIO FLOOR
  // =========================================================================
  const act1Group = new THREE.Group();
  scene.add(act1Group);

  const floorMat = createObsidianFloorMaterial();
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(90, 90), floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -1.6;
  scene.add(floor);

  // Anodized dark-titanium keyboard plinth base
  const plinth = new THREE.Mesh(
    new RoundedBoxGeometry(3.45, 0.56, 2.75, 5, 0.18),
    new THREE.MeshStandardMaterial({ color: 0x0b101b, metalness: 0.9, roughness: 0.26 })
  );
  plinth.position.y = -0.82;
  act1Group.add(plinth);

  // Luminous sapphire switch underglow ring
  const switchGlowMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.72
  });
  const switchGlow = new THREE.Mesh(
    new RoundedBoxGeometry(2.72, 0.10, 2.15, 4, 0.06),
    switchGlowMat
  );
  switchGlow.position.y = -0.50;
  act1Group.add(switchGlow);

  // Movable sculpted 3D Alt Keycap assembly
  const keycapGroup = new THREE.Group();
  act1Group.add(keycapGroup);

  const keyBodyMat = new THREE.MeshPhysicalMaterial({
    color: 0x15223d,
    emissive: 0x0a1630,
    emissiveIntensity: 0.32,
    metalness: 0.25,
    roughness: 0.28,
    clearcoat: 0.72,
    clearcoatRoughness: 0.22
  });
  const keyBody = new THREE.Mesh(new RoundedBoxGeometry(2.52, 0.92, 1.98, 6, 0.24), keyBodyMat);
  keyBody.position.y = 0.02;
  keycapGroup.add(keyBody);

  // Glowing laser-etched top face plate
  const altTex = createAltKeyTexture();
  const altFace = new THREE.Mesh(
    new THREE.PlaneGeometry(2.12, 1.66),
    new THREE.MeshBasicMaterial({ map: altTex, transparent: true })
  );
  altFace.rotation.x = -Math.PI / 2;
  altFace.position.y = 0.485;
  keycapGroup.add(altFace);

  // =========================================================================
  // STAGE 2 (0, 0, 0): v0.2.91 随手面板 (LIVE DARK↔LIGHT MORPH) + 工具箱
  // =========================================================================
  const act2Group = new THREE.Group();
  act2Group.visible = false;
  scene.add(act2Group);

  const panelSlab = buildUISlab({
    width: 11.4,
    height: 6.1,
    depth: 0.20,
    texDark: texPanelDark,
    texLight: texPanelLight,
    accent: 0x3b82f6,
    radius: 0.024
  });
  act2Group.add(panelSlab.group);

  // Subtle 3D glass prism highlight rings hovering over key action icons during Fluent wave
  const keyWaveAccents = [];
  const waveCoords = [
    [-1.08, -1.62, 0x3b82f6], // 截图 C
    [-0.18, -1.62, 0xf59e0b], // 剪贴板 V
    [0.72, -1.62, 0x38bdf8],  // 截图翻译 B
    [-0.60, 0.56, 0x10b981],  // 翻译 T
    [1.82, -0.52, 0xf59e0b],  // 任务 J
    [2.68, -0.52, 0x818cf8],  // 浮引岛 K
    [2.52, -1.62, 0xf59e0b]   // Markdown M
  ];
  for (const [kx, ky, col] of waveCoords) {
    const tile = new THREE.Mesh(
      new RoundedBoxGeometry(0.86, 0.86, 0.08, 3, 0.14),
      new THREE.MeshBasicMaterial({
        color: col,
        transparent: true,
        opacity: 0.0,
        blending: THREE.AdditiveBlending,
        depthWrite: false
      })
    );
    tile.position.set(kx, ky, 0.08);
    panelSlab.group.add(tile);
    keyWaveAccents.push(tile);
  }

  // Secondary v0.2.91 Toolbox floating smoothly behind in parallax
  const toolboxSlab = buildUISlab({
    width: 11.0,
    height: 5.88,
    depth: 0.16,
    texDark: texToolboxDark,
    accent: 0x6366f1,
    radius: 0.024
  });
  toolboxSlab.group.position.set(6.2, 0.3, -4.6);
  toolboxSlab.group.rotation.y = -0.30;
  act2Group.add(toolboxSlab.group);

  // =========================================================================
  // STAGE 3 (32, 0, 0): LIVE CAPTURE + COLOR LOUPE + WINRT OCR + IN-PLACE TRANSLATE
  // =========================================================================
  const act3Group = new THREE.Group();
  act3Group.position.set(32, 0, 0);
  scene.add(act3Group);

  const captureTextures = createCaptureSceneTextures(lakeImg);
  const captureMat = createCaptureStageMaterial(captureTextures.orig, captureTextures.trans);

  // Machined housing behind capture canvas
  const capBody = new THREE.Mesh(
    new RoundedBoxGeometry(11.65, 6.65, 0.18, 4, 0.09),
    new THREE.MeshStandardMaterial({ color: 0x0a0f1d, metalness: 0.86, roughness: 0.24 })
  );
  capBody.position.z = -0.10;
  act3Group.add(capBody);

  const capScreen = new THREE.Mesh(new THREE.PlaneGeometry(11.4, 6.41), captureMat);
  capScreen.position.z = 0.004;
  act3Group.add(capScreen);

  // Real v0.2.91 Capture Toolbar floating forward in Z-depth!
  const toolbarMat = new THREE.MeshBasicMaterial({
    map: texToolbar,
    transparent: true,
    opacity: 0
  });
  const toolbarMesh = new THREE.Mesh(new THREE.PlaneGeometry(5.6, 0.60), toolbarMat);
  toolbarMesh.position.set(0.3, -2.68, 0.45);
  act3Group.add(toolbarMesh);

  // 3D Suira Green-Crosshair Color Picker Loupe
  const loupeTex = createLoupeTexture();
  const loupeMat = new THREE.MeshBasicMaterial({ map: loupeTex, transparent: true, opacity: 0 });
  const loupeMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.75, 2.18), loupeMat);
  loupeMesh.position.set(-1.3, 0.25, 0.62);
  act3Group.add(loupeMesh);

  // =========================================================================
  // STAGE 4 (64, 0, 0 -> 64, 0, -12): v0.2.91 CLIPBOARD DARK + WORKBENCH 6-COLOR FOLDERS
  // =========================================================================
  const act4Group = new THREE.Group();
  act4Group.position.set(64, 0, 0);
  scene.add(act4Group);

  // Wide sleek v0.2.91 Clipboard Dark ribbon in foreground
  const clipSlab = buildUISlab({
    width: 14.0,
    height: 2.52,
    depth: 0.16,
    texDark: texClipDark,
    accent: 0x3b82f6,
    radius: 0.06
  });
  clipSlab.group.position.set(0, -0.35, 2.4);
  act4Group.add(clipSlab.group);

  // Glowing energy ribbon shooting from Clipboard Card #1 into Workbench Tasks!
  const dataRibbon = buildEnergyRibbon([
    [-5.2, -0.1, 2.5],
    [-4.2, 1.8, -1.8],
    [-2.0, 2.4, -6.5],
    [-0.8, 0.4, -11.3]
  ], 0x38bdf8, 0.055);
  act4Group.add(dataRibbon.mesh);

  // Hero v0.2.91 Workbench Dark (6-Color Tactile Folders!)
  const workbenchDarkSlab = buildUISlab({
    width: 10.6,
    height: 6.95,
    depth: 0.20,
    texDark: texWorkbenchDark,
    accent: 0x60a5fa,
    radius: 0.022
  });
  workbenchDarkSlab.group.position.set(-0.6, 0.2, -11.5);
  act4Group.add(workbenchDarkSlab.group);

  // Companion v0.2.91 Workbench Light angled cleanly in heroic parallax depth!
  const workbenchLightSlab = buildUISlab({
    width: 9.8,
    height: 6.42,
    depth: 0.16,
    texDark: texWorkbenchLight,
    accent: 0x93c5fd,
    radius: 0.022
  });
  workbenchLightSlab.mat.uniforms.uBrightness.value = 0.76;
  workbenchLightSlab.group.position.set(10.8, 0.15, -14.8);
  workbenchLightSlab.group.rotation.y = -0.38;
  act4Group.add(workbenchLightSlab.group);

  // =========================================================================
  // STAGE 5 (0, 0, -48): GRAND 3-MONOLITH CURVED GALLERY (MARKDOWN · AI 看板 · 日历)
  // =========================================================================
  const act5Group = new THREE.Group();
  act5Group.position.set(0, 0, -48);
  scene.add(act5Group);

  const mdSlab = buildUISlab({
    width: 10.2,
    height: 6.48,
    depth: 0.18,
    texDark: texMarkdownDark,
    accent: 0xf59e0b,
    radius: 0.022
  });
  mdSlab.group.position.set(-10.8, 0.15, 2.2);
  mdSlab.group.rotation.y = 0.36;
  act5Group.add(mdSlab.group);

  const agentsSlab = buildUISlab({
    width: 10.8,
    height: 7.08,
    depth: 0.22,
    texDark: texAgentsDark,
    accent: 0x38bdf8,
    radius: 0.022
  });
  agentsSlab.group.position.set(0, 0.35, -0.6);
  act5Group.add(agentsSlab.group);

  const calSlab = buildUISlab({
    width: 10.2,
    height: 6.95,
    depth: 0.18,
    texDark: texCalendarDark,
    accent: 0x22c55e,
    radius: 0.022
  });
  calSlab.group.position.set(10.8, 0.15, 2.2);
  calSlab.group.rotation.y = -0.36;
  act5Group.add(calSlab.group);

  // =========================================================================
  // STAGE 6 (0, -24, -48): 4× NATIVE C++20 DLL ARCHITECTURAL VAULT
  // =========================================================================
  const act6Group = new THREE.Group();
  act6Group.position.set(0, -24, -48);
  scene.add(act6Group);

  const dllSpecs = [
    { dll: 'suira_capture.dll', title: 'DXGI 截屏', desc: '零拷贝 GPU 画面捕获', metric: '< 4 ms 延迟', accent: '#38bdf8', idx: '01' },
    { dll: 'suira_stitch.dll', title: 'SIMD 拼接', desc: '长截图高速帧特征对齐', metric: 'AVX2 加速', accent: '#60a5fa', idx: '02' },
    { dll: 'suira_input.dll', title: '输入监听', desc: '原生级热键与无焦点感知', metric: '0 焦点抢占', accent: '#a78bfa', idx: '03' },
    { dll: 'suira_winocr.dll', title: 'WinRT 识字', desc: '离线引擎与版式段落还原', metric: '100% 本地离线', accent: '#34d399', idx: '04' }
  ];

  const dllCards = [];
  dllSpecs.forEach((spec, idx) => {
    const tex = createDllChipTexture(spec);
    const slab = buildUISlab({
      width: 3.15,
      height: 4.20,
      depth: 0.22,
      texDark: tex,
      accent: new THREE.Color(spec.accent).getHex(),
      radius: 0.045
    });
    const x = (idx - 1.5) * 3.85;
    const z = Math.abs(idx - 1.5) * 0.85;
    slab.group.position.set(x, 0, z);
    slab.group.rotation.y = -(idx - 1.5) * 0.16;
    act6Group.add(slab.group);
    dllCards.push({ slab, baseX: x, baseZ: z, idx });
  });

  // Glowing horizontal architectural conduit beam connecting all 4 DLLs
  const vaultConduit = buildEnergyRibbon([
    [-7.5, -0.2, 0.9],
    [-2.5, -0.2, -0.3],
    [2.5, -0.2, -0.3],
    [7.5, -0.2, 0.9]
  ], 0x38bdf8, 0.04);
  act6Group.add(vaultConduit.mesh);

  // =========================================================================
  // STAGE 7 (0, 0, -96): TRUE 3D EXTRUDED SUIRA DUAL-WING EMBLEM FINALE
  // =========================================================================
  const act7Group = new THREE.Group();
  act7Group.position.set(0, 0, -96);
  scene.add(act7Group);

  const emblem = buildSuira3DEmblem();
  emblem.root.position.set(0, 1.72, 0);
  act7Group.add(emblem.root);

  // Subtle converging energy rings around the finale logo
  const ringGeo = new THREE.TorusGeometry(4.4, 0.018, 12, 128);
  const ringMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.26 });
  const logoRing1 = new THREE.Mesh(ringGeo, ringMat);
  logoRing1.position.set(0, 1.72, -0.4);
  act7Group.add(logoRing1);

  const logoRing2 = new THREE.Mesh(
    new THREE.TorusGeometry(5.6, 0.012, 12, 128),
    new THREE.MeshBasicMaterial({ color: 0x60a5fa, transparent: true, opacity: 0.15 })
  );
  logoRing2.position.set(0, 1.72, -0.8);
  act7Group.add(logoRing2);

  // =========================================================================
  // MASTER MOTION-CONTROL CAMERA RIG (32.75 BARS @ 124 BPM — 顶级运镜!)
  // =========================================================================
  const rig = new CinemaRig([
    // --- ACT 1: THE SPARK (0.00s – 7.74s) ---
    // Ultra-low macro orbit around frosted crystal Alt keycap
    { t: 0.00, pos: [-3.9, 1.1, 4.1], target: [0.0, 0.1, 0.0], fov: 32, roll: -5.5, cut: true },
    { t: 2.90, pos: [2.9, 1.5, 4.3], target: [0.0, 0.08, 0.0], fov: 30, roll: 3.5, ease: 'smoother' },
    { t: 5.45, pos: [1.2, 3.6, 2.7], target: [0.0, 0.15, 0.0], fov: 34, roll: 1.5, ease: 'smoother' },
    // Dramatic overhead beat before press (5.80s) -> strike at 6.29s -> crash-zoom dive!
    { t: 6.29, pos: [0.0, 4.3, 1.85], target: [0.0, 0.1, 0.0], fov: 30, roll: 0.0, ease: 'smoother' },
    { t: 7.74, pos: [0.0, 1.15, 0.35], target: [0.0, 0.0, 0.0], fov: 56, roll: 6.5, ease: 'inExpo', cut: true },

    // --- ACT 2: 随手面板 (7.74s – 17.42s) ---
    // Whip-out reveal into monumental 3/4 establishing view of Dark Glass Panel
    { t: 7.75, pos: [-7.2, 2.8, 13.8], target: [0.0, -0.2, 0.0], fov: 50, roll: -4.2, cut: true },
    { t: 9.68, pos: [-3.4, 0.9, 12.2], target: [0.0, -0.2, 0.0], fov: 36, roll: -1.4, ease: 'outExpo' },
    // Low-angle telephoto macro dolly gliding across glowing tool icons -> golden Pro Gem!
    { t: 11.61, pos: [-2.4, -0.9, 5.8], target: [-0.4, -1.1, 0.0], fov: 28, roll: 2.0, ease: 'smoother' },
    { t: 13.85, pos: [3.8, -1.35, 5.6], target: [3.4, -1.75, 0.0], fov: 26, roll: 0.8, ease: 'smoother' },
    // Pull back for live Dark -> Light prism morph sweep + Toolbox reveal!
    { t: 15.60, pos: [2.6, 1.0, 13.0], target: [0.8, -0.15, -0.6], fov: 38, roll: -1.4, ease: 'inOutQuart' },
    { t: 17.42, pos: [10.5, 1.8, 10.2], target: [7.0, 0.0, -3.5], fov: 46, roll: -6.5, ease: 'inExpo', cut: true },

    // --- ACT 3: 精准捕获 · 离线识字 · 原地翻译 (17.42s – 27.10s) ---
    // Whip-pan arrival onto live capture canvas (32, 0, 0)
    { t: 17.43, pos: [24.5, 1.6, 12.2], target: [32.0, -0.15, 0.0], fov: 44, roll: 5.0, cut: true },
    { t: 19.35, pos: [30.2, 0.3, 11.4], target: [32.0, -0.20, 0.0], fov: 35, roll: 0.8, ease: 'outExpo' },
    // Macro zoom-in on Color Picker Loupe & glowing blue selection handle
    { t: 21.60, pos: [29.4, 0.45, 6.6], target: [30.9, 0.15, 0.4], fov: 29, roll: -1.8, ease: 'smoother' },
    // Sweep across right-hand text card as WinRT OCR laser scans & translates EN -> 中文!
    { t: 24.40, pos: [34.8, 0.25, 8.2], target: [33.8, 0.05, 0.0], fov: 31, roll: 1.4, ease: 'smoother' },
    { t: 26.20, pos: [33.6, 0.35, 11.2], target: [32.3, -0.15, 0.0], fov: 35, roll: 0.0, ease: 'smoother' },
    { t: 27.10, pos: [41.0, 0.9, 9.2], target: [39.0, 0.0, 0.0], fov: 48, roll: -6.5, ease: 'inExpo', cut: true },

    // --- ACT 4: 剪贴板 & 任务匣 (27.10s – 38.71s) ---
    // Low Porsche-style banked tracking shot right along Clipboard Dark gallery ribbon!
    { t: 27.11, pos: [55.2, 0.55, 8.8], target: [59.8, -0.35, 2.4], fov: 36, roll: 4.5, cut: true },
    { t: 29.80, pos: [61.2, 0.15, 8.0], target: [62.2, -0.35, 2.4], fov: 32, roll: 1.0, ease: 'smoother' },
    { t: 32.10, pos: [69.5, 0.65, 8.8], target: [66.2, -0.3, 2.4], fov: 35, roll: -3.2, ease: 'smoother' },
    // Crane up & follow the sapphire data-ribbon right into v0.2.91 我的任务 (6-Color Folders)!
    { t: 34.40, pos: [60.8, 1.8, 2.2], target: [63.8, 0.05, -11.5], fov: 36, roll: 1.8, ease: 'inOutQuart' },
    { t: 36.80, pos: [66.6, 0.75, 1.6], target: [64.4, 0.05, -11.8], fov: 35, roll: -1.2, ease: 'smoother' },
    { t: 38.71, pos: [72.5, 2.5, -4.5], target: [66.0, 0.0, -14.0], fov: 46, roll: -5.5, ease: 'inExpo', cut: true },

    // --- ACT 5: 沉浸创作 & AI 看板 3-MONOLITH GALLERY (38.71s – 48.39s) ---
    // Sweep in past Markdown Dark -> hero lock on AI 看板 -> glide past 日历 -> majestic wide constellation!
    { t: 38.72, pos: [-14.2, 1.2, -35.5], target: [-10.6, 0.15, -45.8], fov: 38, roll: 4.0, cut: true },
    { t: 40.80, pos: [-8.6, 0.3, -36.5], target: [-10.0, 0.15, -45.8], fov: 32, roll: 0.8, ease: 'outExpo' },
    // Hero centerpiece orbit onto v0.2.91 AI 看板!
    { t: 43.20, pos: [-1.4, 0.55, -35.8], target: [0.0, 0.25, -48.6], fov: 33, roll: -1.0, ease: 'inOutQuart' },
    { t: 45.40, pos: [8.8, 0.45, -36.2], target: [9.8, 0.15, -45.8], fov: 33, roll: -2.0, ease: 'smoother' },
    // Grand wide crane reveal uniting Markdown + AI 看板 + 日历 cleanly edge-to-edge!
    { t: 47.70, pos: [0.0, 3.2, -21.8], target: [0.0, -0.35, -47.6], fov: 44, roll: 0.0, ease: 'smoother' },
    { t: 48.39, pos: [0.0, -4.5, -28.0], target: [0.0, -16.0, -48.0], fov: 50, roll: 5.0, ease: 'inExpo', cut: true },

    // --- ACT 6: 4× NATIVE C++20 ARCHITECTURAL VAULT (48.39s – 54.19s) ---
    // Dramatic vertical plunge into the glowing silicon monolith vault framing all 4 DLLs!
    { t: 48.40, pos: [-8.8, -21.2, -33.0], target: [-0.8, -24.2, -48.0], fov: 44, roll: -4.8, cut: true },
    { t: 50.60, pos: [-2.8, -23.4, -31.8], target: [0.0, -24.2, -48.0], fov: 35, roll: -1.2, ease: 'outExpo' },
    { t: 52.80, pos: [4.8, -23.1, -32.0], target: [0.2, -24.2, -48.0], fov: 35, roll: 1.8, ease: 'smoother' },
    { t: 54.19, pos: [0.0, -23.6, -40.5], target: [0.0, -24.0, -48.0], fov: 52, roll: 0.0, ease: 'inExpo', cut: true },

    // --- ACT 7: 随序 SUIRA 3D EMBLEM FINALE (54.19s – 63.40s) ---
    // Dramatic macro emergence -> regal slow telephoto dolly-back with generous room for lockup!
    { t: 54.20, pos: [-3.8, 2.4, -88.2], target: [0.0, 1.35, -96.0], fov: 28, roll: -3.5, cut: true },
    { t: 56.13, pos: [1.4, 1.5, -83.2], target: [0.0, 0.65, -96.0], fov: 32, roll: 1.0, ease: 'outExpo' },
    { t: 59.50, pos: [0.0, 0.85, -78.8], target: [0.0, 0.25, -96.0], fov: 35, roll: 0.0, ease: 'smoother' },
    { t: 63.40, pos: [0.0, 0.75, -77.5], target: [0.0, 0.20, -96.0], fov: 36, roll: 0.0, ease: 'smoother' }
  ]);

  // === DETERMINISTIC FRAME SEEK FUNCTION ===
  function seek(t) {
    t = clamp(t, 0, TOTAL_DURATION);

    // 1. Evaluate Motion-Control Camera
    const cam = rig.evaluate(t);
    camera.position.set(cam.pos[0], cam.pos[1], cam.pos[2]);
    camera.lookAt(cam.target[0], cam.target[1], cam.target[2]);
    if (Math.abs(cam.roll) > 0.001) {
      camera.rotateZ(THREE.MathUtils.degToRad(cam.roll));
    }
    camera.fov = cam.fov;
    camera.updateProjectionMatrix();

    // 2. Dynamic Studio Lights following active stage
    const act = getActAt(t);
    const stageCenter =
      act.id === 'act3' ? [32, 0, 0] :
      act.id === 'act4' ? [64, 0, -5] :
      act.id === 'act5' ? [0, 0, -48] :
      act.id === 'act6' ? [0, -24, -48] :
      act.id === 'act7' ? [0, 0, -96] : [0, 0, 0];

    rimCyan.position.set(
      stageCenter[0] + Math.cos(t * 0.9) * 8.5,
      stageCenter[1] + 4.5,
      stageCenter[2] + Math.sin(t * 0.9) * 6.5
    );
    rimWarm.position.set(
      stageCenter[0] - Math.cos(t * 0.7) * 7.5,
      stageCenter[1] - 2.2,
      stageCenter[2] + 6.5
    );
    heroSweepLight.position.set(
      stageCenter[0] + Math.sin(t * 1.1) * 9.0,
      stageCenter[1] + 2.8,
      stageCenter[2] + 6.2
    );

    // Move studio floor cleanly beneath active stage
    floor.position.set(stageCenter[0], stageCenter[1] - 4.1, stageCenter[2]);
    if (act.id === 'act1') floor.position.set(0, -1.12, 0);
    floorMat.uniforms.uTime.value = t;

    // Subtle floating particle drift
    motes.position.y = Math.sin(t * 0.35) * 0.45;
    motes.rotation.y = t * 0.008;

    // 3. ACT 1 ANIMATIONS (Alt Keycap press & shockwave)
    act1Group.visible = t < 7.82;
    if (act1Group.visible) {
      // Crisp mechanical press at t = 6.29s (Beat 13!)
      const pressDown = smoothstep(6.22, 6.32, t);
      const rebound = smoothstep(6.48, 6.72, t);
      const depression = pressDown * (1.0 - rebound * 0.72);
      keycapGroup.position.y = -depression * 0.30;
      switchGlowMat.opacity = 0.45 + Math.sin(t * 2.2) * 0.12 + pressDown * 1.3;
      keyBodyMat.emissiveIntensity = 0.32 + pressDown * 1.1;

      // Radial shockwave expanding across obsidian floor!
      if (t >= 6.29) {
        const dt = t - 6.29;
        floorMat.uniforms.uRippleRadius.value = dt * 16.5;
        floorMat.uniforms.uRippleAlpha.value = clamp(1.0 - dt * 0.78, 0, 1);
      } else {
        floorMat.uniforms.uRippleRadius.value = -1.0;
        floorMat.uniforms.uRippleAlpha.value = 0.0;
      }
    } else {
      floorMat.uniforms.uRippleRadius.value = -1.0;
      floorMat.uniforms.uRippleAlpha.value = 0.0;
    }

    // 4. ACT 2 ANIMATIONS (v0.2.91 Panel reveal + Fluent key wave + Dark↔Light Prism Morph)
    act2Group.visible = t >= 7.72 && t <= 17.55;
    if (act2Group.visible) {
      const a2 = t - 7.74;
      const enter = easeOutExpo(clamp(a2 / 1.15));
      panelSlab.group.scale.setScalar(lerp(0.86, 1.0, enter));
      panelSlab.group.position.y = lerp(-0.85, 0.05, enter) + Math.sin(t * 1.3) * 0.06;

      // Specular glass sheen gliding across panel
      panelSlab.mat.uniforms.uSheenPos.value = lerp(-0.4, 1.4, smoothstep(8.2, 13.8, t));

      // Live Dark -> Light -> Dark theme prism morph sweep! (14.1s .. 16.9s)
      const morphSweep = lerp(-0.22, 1.24, smootherstep(14.10, 16.10, t));
      panelSlab.mat.uniforms.uMorph.value = morphSweep;

      // Fluent light wave pulsing subtle 3D accent tiles across key rows (9.2s .. 13.5s)
      keyWaveAccents.forEach((tile, i) => {
        const peakT = 9.5 + i * 0.38;
        const pulse = Math.exp(-Math.pow((t - peakT) * 2.4, 2));
        tile.material.opacity = pulse * 0.18;
        tile.position.z = 0.04 + pulse * 0.18;
      });

      // Secondary Toolbox sweeps forward slightly near end of Act 2
      const tbReveal = smoothstep(14.9, 17.0, t);
      toolboxSlab.group.position.set(lerp(8.2, 6.2, tbReveal), 0.25, lerp(-6.5, -4.4, tbReveal));
      toolboxSlab.mat.uniforms.uOpacity.value = 0.35 + tbReveal * 0.65;
    }

    // 5. ACT 3 ANIMATIONS (Live Capture Snap + Color Loupe + WinRT OCR Laser + In-Place Translate)
    act3Group.visible = t >= 17.30 && t <= 27.25;
    if (act3Group.visible) {
      // Smooth selection box drag & lock (17.9s .. 19.2s)
      const drag = easeOutExpo(clamp((t - 17.85) / 1.15));
      const minX = lerp(0.50, 0.138, drag);
      const maxX = lerp(0.50, 0.862, drag);
      const minY = lerp(0.50, 0.175, drag);
      const maxY = lerp(0.50, 0.842, drag);
      captureMat.uniforms.uSelMin.value.set(minX, minY);
      captureMat.uniforms.uSelMax.value.set(maxX, maxY);
      captureMat.uniforms.uDimAmount.value = smoothstep(17.85, 18.85, t);
      captureMat.uniforms.uBorderAlpha.value = smoothstep(17.80, 18.45, t);

      // Floating v0.2.91 Capture Toolbar springs forward in Z-depth!
      const tbIn = easeOutBack(clamp((t - 18.85) / 0.65), 1.3);
      toolbarMat.opacity = clamp((t - 18.85) / 0.35);
      toolbarMesh.position.y = lerp(-3.15, -2.52, clamp(tbIn, 0, 1.15));
      toolbarMesh.position.z = lerp(0.1, 0.48, clamp(tbIn, 0, 1.1));

      // Green-crosshair Color Picker Loupe glides across dawn sky (20.4s .. 23.4s)
      const loupeIn = smoothstep(20.4, 20.85, t) * (1 - smoothstep(22.9, 23.45, t));
      loupeMat.opacity = loupeIn;
      const lMove = smootherstep(20.6, 22.8, t);
      loupeMesh.position.set(lerp(-2.5, -0.8, lMove), lerp(0.55, 0.05, lMove), 0.62);

      // WinRT Offline OCR Cyan Laser Scan Curtain (23.2s .. 24.8s)
      const scanP = clamp((t - 23.20) / 1.45);
      captureMat.uniforms.uScanY.value = lerp(0.86, 0.16, scanP);
      captureMat.uniforms.uScanActive.value =
        smoothstep(23.15, 23.35, t) * (1 - smoothstep(24.55, 24.85, t));

      // In-Place Overlay Translation sweep EN -> 中文 (24.0s .. 25.6s)
      captureMat.uniforms.uTransProgress.value = lerp(0.0, 1.12, smootherstep(23.95, 25.55, t));
    }

    // 6. ACT 4 ANIMATIONS (Clipboard Dark -> Energy Ribbon -> Workbench 6-Color Folders)
    act4Group.visible = t >= 26.95 && t <= 38.85;
    if (act4Group.visible) {
      clipSlab.mat.uniforms.uSheenPos.value = lerp(-0.3, 1.3, smoothstep(27.5, 32.5, t));
      workbenchDarkSlab.mat.uniforms.uSheenPos.value = lerp(-0.3, 1.3, smoothstep(33.2, 38.0, t));

      // Luminous data ribbon arcs from Clipboard Card #1 into Workbench!
      const ribP = clamp((t - 31.6) / 2.2);
      dataRibbon.mat.uniforms.uHead.value = lerp(-0.05, 1.25, ribP);
      dataRibbon.mat.uniforms.uTail.value = lerp(-0.55, 0.75, ribP);
      dataRibbon.mat.uniforms.uOpacity.value = smoothstep(31.5, 31.9, t) * (1 - smoothstep(34.2, 35.0, t));
    }

    // 7. ACT 5 ANIMATIONS (3-Monolith Curved Gallery: Markdown · AI 看板 · 日历)
    act5Group.visible = t >= 38.55 && t <= 48.55;
    if (act5Group.visible) {
      mdSlab.group.position.y = 0.15 + Math.sin(t * 1.1) * 0.08;
      agentsSlab.group.position.y = 0.35 + Math.sin(t * 1.1 + 1.4) * 0.08;
      calSlab.group.position.y = 0.15 + Math.sin(t * 1.1 + 2.8) * 0.08;
      mdSlab.mat.uniforms.uSheenPos.value = lerp(-0.3, 1.3, smoothstep(39.0, 42.0, t));
      agentsSlab.mat.uniforms.uSheenPos.value = lerp(-0.3, 1.3, smoothstep(41.8, 45.2, t));
      calSlab.mat.uniforms.uSheenPos.value = lerp(-0.3, 1.3, smoothstep(44.2, 47.6, t));
    }

    // 8. ACT 6 ANIMATIONS (4× Native C++20 DLL Architectural Monoliths)
    act6Group.visible = t >= 48.25 && t <= 54.35;
    if (act6Group.visible) {
      dllCards.forEach(({ slab, baseX, baseZ, idx }) => {
        const pop = easeOutExpo(clamp((t - (48.45 + idx * 0.16)) / 0.85));
        slab.group.position.set(baseX, lerp(-3.6, 0.0, pop) + Math.sin(t * 1.7 + idx) * 0.07, baseZ);
        slab.mat.uniforms.uSheenPos.value = lerp(-0.3, 1.4, smoothstep(49.0 + idx * 0.25, 53.5, t));
      });
      const cp = ((t - 48.4) * 0.55) % 1.4;
      vaultConduit.mat.uniforms.uHead.value = cp;
      vaultConduit.mat.uniforms.uTail.value = cp - 0.45;
    }

    // 9. ACT 7 ANIMATIONS (True 3D Extruded SUIRA Emblem Finale)
    act7Group.visible = t >= 54.05;
    if (act7Group.visible) {
      const a7 = t - 54.20;
      const arrive = easeOutExpo(clamp(a7 / 1.85));
      emblem.root.scale.setScalar(lerp(0.62, 0.88, arrive));
      // Subtle heroic showcase float & gentle bevel-catching turn
      emblem.root.rotation.y = Math.sin(clamp(a7 / 4.0, 0, 1) * Math.PI * 0.5) * 0.0 - Math.sin(a7 * 0.45) * 0.14;
      emblem.root.rotation.x = Math.cos(a7 * 0.35) * 0.04;
      // Dual wings converge cleanly into lock at 55.6s!
      const wingSpread = (1 - easeOutExpo(clamp(a7 / 1.55))) * 0.65;
      emblem.wingTop.position.y = 1377 * 0.00285 + wingSpread;
      emblem.wingBot.position.y = 1377 * 0.00285 - wingSpread;

      logoRing1.rotation.z = t * 0.22;
      logoRing1.rotation.x = 0.25 + Math.sin(t * 0.5) * 0.08;
      logoRing2.rotation.z = -t * 0.16;
      logoRing2.rotation.y = 0.18;

      // Sweeping studio key light across metallic wings for realistic specular gleam!
      heroSweepLight.position.set(
        Math.sin(a7 * 1.15 - 0.8) * 8.5,
        2.5,
        -90.2
      );
    }

    // 10. CINEMA POST-PROCESSING UNIFORMS
    cinemaPass.uniforms.uTime.value = t;
    cinemaPass.uniforms.uVelocity.value = cam.speed;

    // Beat-synced subtle impact flashes on Alt strike (6.29s), Act 2 arrival (7.74s), Finale lock (56.13s)
    const f1 = Math.exp(-Math.pow((t - 6.29) * 9.5, 2)) * 0.55;
    const f2 = Math.exp(-Math.pow((t - 7.74) * 10.0, 2)) * 0.82;
    const f3 = Math.exp(-Math.pow((t - 54.20) * 8.0, 2)) * 0.48;
    const f4 = Math.exp(-Math.pow((t - 56.13) * 6.5, 2)) * 0.32;
    cinemaPass.uniforms.uFlash.value = clamp(f1 + f2 + f3 + f4, 0, 1);

    // Anamorphic sapphire flare on peak hero moments (Alt strike + Finale Logo Lock!)
    const fl1 = Math.exp(-Math.pow((t - 6.32) * 3.8, 2)) * 0.9;
    const fl2 = smoothstep(55.2, 56.4, t) * (1 - smoothstep(58.5, 61.5, t)) * 0.85;
    cinemaPass.uniforms.uFlare.value = clamp(fl1 + fl2, 0, 1);

    // Graceful fade-in from pure black (0.0s..0.9s) and fade-out at end (61.8s..63.4s)
    const fadeIn = smoothstep(0.0, 0.9, t);
    const fadeOut = 1.0 - smoothstep(61.8, 63.4, t);
    cinemaPass.uniforms.uFade.value = fadeIn * fadeOut;

    composer.render();

    if (hudUpdateFn) hudUpdateFn(t, act, cam);
  }

  return { seek, totalDuration: TOTAL_DURATION, acts: ACTS };
}
