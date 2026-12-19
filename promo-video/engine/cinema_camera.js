/**
 * SUIRA Flagship Promo — Precision 124 BPM Motion-Control Cinematography Engine
 *
 * Implements:
 * - Musical beat-grid timeline (124 BPM, 1 bar = 1.935484s, 32.75 bars = 63.40s)
 * - Catmull-Rom 3D spline camera position & independent lookAt target trajectories
 * - Non-linear speed-ramping (whip-in / bullet-time macro glide / whip-out)
 * - Dynamic FOV (dolly-zoom / telephoto compression) & Dutch roll banking
 * - Real-time angular & linear velocity telemetry driving post-processing motion streaks
 */

export const BPM = 124;
export const BEAT = 60 / BPM;          // 0.4838709677s
export const BAR = BEAT * 4;           // 1.9354838710s
export const TOTAL_DURATION = 63.4;    // 63.4s master cut

export const ACTS = [
  { id: 'act1', num: '01', name: '一键唤起', en: 'THE SPARK', start: 0.0, end: BAR * 4 },          // 0.00 - 7.74
  { id: 'act2', num: '02', name: '随手面板', en: 'QUICK PANEL', start: BAR * 4, end: BAR * 9 },    // 7.74 - 17.42
  { id: 'act3', num: '03', name: '精准捕获', en: 'CAPTURE & OCR', start: BAR * 9, end: BAR * 14 }, // 17.42 - 27.10
  { id: 'act4', num: '04', name: '整理归档', en: 'COLLECT & TASKS', start: BAR * 14, end: BAR * 20 }, // 27.10 - 38.71
  { id: 'act5', num: '05', name: '沉浸工作流', en: 'WORKSPACE FLOW', start: BAR * 20, end: BAR * 25 }, // 38.71 - 48.39
  { id: 'act6', num: '06', name: '原生内核', en: 'NATIVE C++20', start: BAR * 25, end: BAR * 28 },    // 48.39 - 54.19
  { id: 'act7', num: '07', name: '随序 SUIRA', en: 'LAUNCH', start: BAR * 28, end: TOTAL_DURATION }   // 54.19 - 63.40
];

export const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
export const lerp = (a, b, t) => a + (b - a) * t;
export const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / Math.max(1e-6, e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
export const smootherstep = (e0, e1, x) => {
  const t = clamp((x - e0) / Math.max(1e-6, e1 - e0), 0, 1);
  return t * t * t * (t * (t * 6 - 15) + 10);
};
export const easeOutExpo = t => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp(t)));
export const easeInExpo = t => (t <= 0 ? 0 : Math.pow(2, 10 * clamp(t) - 10));
export const easeInOutQuart = t => {
  t = clamp(t);
  return t < 0.5 ? 8 * t * t * t * t : 1 - Math.pow(-2 * t + 2, 4) / 2;
};
export const easeOutBack = (t, s = 1.5) => {
  t = clamp(t) - 1;
  return 1 + (s + 1) * t * t * t + s * t * t;
};

/**
 * Speed-ramp warp: fast entry, ultra-smooth slow-motion middle, crisp exit acceleration
 */
export function speedRamp(u, entryPower = 0.28, exitPower = 0.25) {
  u = clamp(u);
  // Blend linear slow middle with fast edges using smooth cubic shaping
  const s = u - (0.16 * Math.sin(u * Math.PI * 2)) / (Math.PI * 2);
  const fastIn = 1 - Math.pow(1 - u, 2.4);
  const fastOut = Math.pow(u, 2.4);
  const wIn = smoothstep(0.0, 0.35, 1 - u);
  const wOut = smoothstep(0.65, 1.0, u);
  return clamp(lerp(lerp(s, fastIn, wIn * entryPower), fastOut, wOut * exitPower));
}

/**
 * Catmull-Rom 1D / 3D spline evaluator over array of [t, val] or [t, [x,y,z]]
 */
function catmull1D(p0, p1, p2, p3, u) {
  const u2 = u * u;
  const u3 = u2 * u;
  return 0.5 * (
    (2 * p1) +
    (-p0 + p2) * u +
    (2 * p0 - 5 * p1 + 4 * p2 - p3) * u2 +
    (-p0 + 3 * p1 - 3 * p2 + p3) * u3
  );
}

/**
 * Keyframe Track Evaluator with Catmull-Rom smoothing (or sharp cut when `cut: true`)
 * Each keyframe: { t, pos:[x,y,z], target:[x,y,z], fov, roll, ease? }
 */
export class CinemaRig {
  constructor(keyframes) {
    this.kf = keyframes;
  }

  sampleRaw(t) {
    const kf = this.kf;
    if (t <= kf[0].t) return { ...kf[0] };
    const last = kf[kf.length - 1];
    if (t >= last.t) return { ...last };

    let i = 0;
    while (i < kf.length - 2 && t >= kf[i + 1].t) i++;

    const k1 = kf[i];
    const k2 = kf[i + 1];
    const span = Math.max(1e-5, k2.t - k1.t);
    let u = clamp((t - k1.t) / span);

    // Support custom segment easing (e.g. whip-in, whip-out, expo)
    if (k2.ease === 'outExpo') u = easeOutExpo(u);
    else if (k2.ease === 'inExpo') u = easeInExpo(u);
    else if (k2.ease === 'inOutQuart') u = easeInOutQuart(u);
    else if (k2.ease === 'smoother') u = smootherstep(0, 1, u);
    else if (k2.ease === 'ramp') u = speedRamp(u);

    // If either side marks a hard cut boundary, use pure cubic interpolation without spline overshoot
    const prevBreak = k1.cut || i === 0;
    const nextBreak = k2.cut || i + 1 >= kf.length - 1;
    const k0 = prevBreak ? k1 : kf[i - 1];
    const k3 = nextBreak ? k2 : kf[i + 2];

    const interpVec = (key) => {
      if (k2.linear || (prevBreak && nextBreak)) {
        return [
          lerp(k1[key][0], k2[key][0], u),
          lerp(k1[key][1], k2[key][1], u),
          lerp(k1[key][2], k2[key][2], u)
        ];
      }
      return [
        catmull1D(k0[key][0], k1[key][0], k2[key][0], k3[key][0], u),
        catmull1D(k0[key][1], k1[key][1], k2[key][1], k3[key][1], u),
        catmull1D(k0[key][2], k1[key][2], k2[key][2], k3[key][2], u)
      ];
    };

    const pos = interpVec('pos');
    const target = interpVec('target');
    const fov = lerp(k1.fov, k2.fov, smoothstep(0, 1, u));
    const roll = lerp(k1.roll, k2.roll, smoothstep(0, 1, u));

    return { pos, target, fov, roll };
  }

  evaluate(t) {
    const cur = this.sampleRaw(t);
    const dt = 0.016;
    const prev = this.sampleRaw(Math.max(0, t - dt));
    const dx = cur.pos[0] - prev.pos[0];
    const dy = cur.pos[1] - prev.pos[1];
    const dz = cur.pos[2] - prev.pos[2];
    const tx = cur.target[0] - prev.target[0];
    const ty = cur.target[1] - prev.target[1];
    const tz = cur.target[2] - prev.target[2];

    // Linear + lookAt swing speed (units/sec) for velocity-driven motion blur & aberration
    const speed = (Math.hypot(dx, dy, dz) + Math.hypot(tx, ty, tz) * 0.7) / dt;

    // Subtle organic Technocrane gimbal breath (disabled during rapid cuts & hero logo lock)
    const breathAmp = smoothstep(0.0, 2.0, t) * (1 - smoothstep(58.0, 62.0, t)) * 0.032;
    const bx = Math.sin(t * 1.15) * breathAmp;
    const by = Math.cos(t * 0.87 + 0.6) * breathAmp * 0.7;

    return {
      pos: [cur.pos[0] + bx, cur.pos[1] + by, cur.pos[2]],
      target: cur.target,
      fov: cur.fov,
      roll: cur.roll,
      speed
    };
  }
}

export function getActAt(t) {
  for (let i = ACTS.length - 1; i >= 0; i--) {
    if (t >= ACTS[i].start) return ACTS[i];
  }
  return ACTS[0];
}
