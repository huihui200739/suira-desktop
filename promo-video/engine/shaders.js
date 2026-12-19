/**
 * SUIRA Flagship Promo — Bright Apple-White / Pearl-Porcelain GLSL Cinema Shaders
 */
import * as THREE from '../../code-cinema/node_modules/three/build/three.module.js';

/**
 * 1. Bright Studio Filmic Post-Processing ShaderPass
 * - Velocity-driven subtle radial whip blur & micro chromatic aberration during fast cuts
 * - Gentle sunlit sky-blue anamorphic shimmer on hero peaks
 * - Soft airy bright-studio vignette (never muddy dark corners!)
 * - Clean fade to luminous pearl white (#F6F9FE) at intro/outro
 */
export const CinemaPostShader = {
  uniforms: {
    tDiffuse: { value: null },
    uTime: { value: 0 },
    uVelocity: { value: 0 },
    uFlash: { value: 0 },
    uFade: { value: 1 },
    uFlare: { value: 0 }
  },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */`
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uVelocity;
    uniform float uFlash;
    uniform float uFade;
    uniform float uFlare;
    varying vec2 vUv;

    float hash(vec2 p) {
      return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
    }

    void main() {
      vec2 center = vUv - 0.5;
      float dist = length(center);

      // Velocity-driven subtle radial whip blur (strictly zero during crisp hero holds)
      float v = clamp((uVelocity - 10.0) / 36.0, 0.0, 1.0);
      float blurAmt = v * v * 0.011;
      float caAmt = (0.0003 + v * v * 0.0036) * smoothstep(0.20, 0.78, dist);

      vec3 col = vec3(0.0);
      if (blurAmt > 0.0002) {
        vec2 dir = center * blurAmt;
        for (int i = -2; i <= 2; i++) {
          float fi = float(i) * 0.4;
          vec2 u = vUv - dir * fi;
          col.r += texture2D(tDiffuse, u + center * caAmt).r;
          col.g += texture2D(tDiffuse, u).g;
          col.b += texture2D(tDiffuse, u - center * caAmt).b;
        }
        col /= 5.0;
      } else {
        col.r = texture2D(tDiffuse, vUv + center * caAmt).r;
        col.g = texture2D(tDiffuse, vUv).g;
        col.b = texture2D(tDiffuse, vUv - center * caAmt).b;
      }

      // Subtle radiant sky-blue / pearl anamorphic shimmer band on peak moments
      if (uFlare > 0.001) {
        float horiz = exp(-abs(vUv.y - 0.5) * 28.0) * exp(-abs(vUv.x - 0.5) * 2.2);
        col += vec3(0.18, 0.54, 0.96) * horiz * 0.22 * uFlare;
      }

      col = clamp(col, 0.0, 1.0);

      // Very gentle airy peripheral polish (soft cool-blue edge breath, zero gloomy darkness)
      float edgeSoft = smoothstep(0.54, 1.12, dist) * 0.075;
      col = mix(col, vec3(0.86, 0.91, 0.98), edgeSoft);

      // Clean luminous white-sky flash on beat impacts
      col = mix(col, vec3(0.97, 0.99, 1.0), clamp(uFlash * 0.58, 0.0, 0.85));

      // Ultra-fine filmic dither (prevents subtle gradient banding)
      float grain = (hash(vUv * vec2(1920.0, 1080.0) + fract(uTime * 17.3)) - 0.5) * 0.006;
      col += grain;

      // Graceful fade to bright pearl-porcelain white (#F5F8FE) at intro/outro
      vec3 pearlWhite = vec3(0.961, 0.976, 0.996);
      col = mix(pearlWhite, col, clamp(uFade, 0.0, 1.0));

      gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    }
  `
};

/**
 * 2. Bright Pearl-Porcelain & Sunlit Sky Cyclorama Backdrop Shader
 */
export function createBrightSkyDomeMaterial() {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 }
    },
    vertexShader: /* glsl */`
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      uniform float uTime;
      varying vec3 vDir;
      void main() {
        float y = clamp(vDir.y * 0.5 + 0.5, 0.0, 1.0);
        // Pure Apple studio cyclorama: soft ice-blue horizon -> luminous pearl zenith -> airy white floor
        vec3 colBottom = vec3(0.91, 0.945, 0.99);
        vec3 colHorizon = vec3(0.955, 0.974, 0.998);
        vec3 colTop = vec3(0.885, 0.935, 0.995);

        vec3 col = mix(colBottom, colHorizon, smoothstep(0.15, 0.52, y));
        col = mix(col, colTop, smoothstep(0.52, 0.95, y));

        // Subtle warm-champagne & soft-sky studio softbox light lobes
        float lobe1 = pow(max(0.0, dot(vDir, normalize(vec3(0.55, 0.45, 0.70)))), 5.0);
        float lobe2 = pow(max(0.0, dot(vDir, normalize(vec3(-0.65, 0.30, -0.55)))), 4.0);
        col += vec3(0.04, 0.025, 0.005) * lobe1;  // subtle warm sunlit gleam
        col += vec3(-0.02, 0.015, 0.05) * lobe2;  // crisp azure softbox tint

        gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
      }
    `
  });
}

/**
 * 3. Rounded Glass UI Screen Shader (Light Primary + Optional Live Light↔Dark Prism Morph)
 */
export function createGlassScreenMaterial(texPrimary, texSecondary = null) {
  return new THREE.ShaderMaterial({
    transparent: true,
    side: THREE.FrontSide,
    uniforms: {
      uTexA: { value: texPrimary },
      uTexB: { value: texSecondary || texPrimary },
      uMorph: { value: -0.25 },     // sweeping diagonal prism wipe
      uHasMorph: { value: texSecondary ? 1.0 : 0.0 },
      uRadius: { value: 0.024 },
      uAspect: { value: 1.87 },
      uSheenPos: { value: -0.6 },
      uBrightness: { value: 1.0 },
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
      uniform sampler2D uTexA;
      uniform sampler2D uTexB;
      uniform float uMorph;
      uniform float uHasMorph;
      uniform float uRadius;
      uniform float uAspect;
      uniform float uSheenPos;
      uniform float uBrightness;
      uniform float uOpacity;
      varying vec2 vUv;

      float roundedBoxSDF(vec2 p, vec2 b, float r) {
        vec2 q = abs(p) - b + r;
        return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
      }

      void main() {
        vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
        vec2 halfSize = vec2(uAspect * 0.5, 0.5);
        float d = roundedBoxSDF(p, halfSize, uRadius);
        float mask = 1.0 - smoothstep(-0.0025, 0.0025, d);
        if (mask < 0.005) discard;

        vec4 cA = texture2D(uTexA, vUv);
        vec4 col = cA;

        if (uHasMorph > 0.5) {
          vec4 cB = texture2D(uTexB, vUv);
          float diag = vUv.x * 0.85 + (1.0 - vUv.y) * 0.15;
          float edge = smoothstep(uMorph - 0.03, uMorph + 0.03, diag);
          col = mix(cB, cA, edge);

          // Sleek sky-blue refractive glass prism line during theme showcase
          float beam = exp(-abs(diag - uMorph) * 62.0) * smoothstep(-0.06, 0.05, uMorph) * (1.0 - smoothstep(0.96, 1.08, uMorph));
          col.rgb = mix(col.rgb, vec3(0.22, 0.62, 1.0), clamp(beam * 0.72, 0.0, 0.8));
        }

        // Subtle sunlit glass specular reflection sheen
        float sheenCoord = vUv.x * 0.72 + vUv.y * 0.38;
        float sheen = exp(-pow((sheenCoord - uSheenPos) * 9.0, 2.0)) * 0.08;
        col.rgb += vec3(0.92, 0.96, 1.0) * sheen;

        // Crisp subtle cool-slate edge hairline so bright white screens stay razor-defined!
        float rim = smoothstep(-0.008, -0.001, d) * mask;
        col.rgb = mix(col.rgb, vec3(0.76, 0.84, 0.94), rim * 0.45);

        col.rgb *= uBrightness;
        gl_FragColor = vec4(clamp(col.rgb, 0.0, 1.0), mask * uOpacity);
      }
    `
  });
}

/**
 * 4. Bright Live Region Capture + WinRT Offline OCR Scan + In-Place Translation Shader
 */
export function createCaptureStageMaterial(texOrig, texTrans) {
  return new THREE.ShaderMaterial({
    transparent: true,
    uniforms: {
      uTexOrig: { value: texOrig },
      uTexTrans: { value: texTrans },
      uSelMin: { value: new THREE.Vector2(0.14, 0.18) },
      uSelMax: { value: new THREE.Vector2(0.86, 0.84) },
      uDimAmount: { value: 0.0 },
      uBorderAlpha: { value: 0.0 },
      uScanY: { value: 1.25 },
      uScanActive: { value: 0.0 },
      uTransProgress: { value: 0.0 },
      uAspect: { value: 1.777 },
      uRadius: { value: 0.025 }
    },
    vertexShader: /* glsl */`
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      uniform sampler2D uTexOrig;
      uniform sampler2D uTexTrans;
      uniform vec2 uSelMin;
      uniform vec2 uSelMax;
      uniform float uDimAmount;
      uniform float uBorderAlpha;
      uniform float uScanY;
      uniform float uScanActive;
      uniform float uTransProgress;
      uniform float uAspect;
      uniform float uRadius;
      varying vec2 vUv;

      float roundedBoxSDF(vec2 p, vec2 b, float r) {
        vec2 q = abs(p) - b + r;
        return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
      }

      void main() {
        vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
        float d = roundedBoxSDF(p, vec2(uAspect * 0.5, 0.5), uRadius);
        float mask = 1.0 - smoothstep(-0.0025, 0.0025, d);
        if (mask < 0.005) discard;

        bool inside = vUv.x >= uSelMin.x && vUv.x <= uSelMax.x && vUv.y >= uSelMin.y && vUv.y <= uSelMax.y;
        float topDown = 1.0 - vUv.y;

        vec4 origCol = texture2D(uTexOrig, vUv);
        vec4 transCol = texture2D(uTexTrans, vUv);

        float tMix = inside ? smoothstep(uTransProgress + 0.035, uTransProgress - 0.035, topDown) : 0.0;
        vec3 col = mix(origCol.rgb, transCol.rgb, tMix);

        // Light-mode signature: exterior gently dims to cool slate mist, interior stays 100% pure crisp!
        if (!inside) {
          col = mix(col, col * 0.58 + vec3(0.06, 0.09, 0.14), uDimAmount);
        } else {
          if (uScanActive > 0.01) {
            float dy = vUv.y - uScanY;
            float line = exp(-abs(dy) * 125.0);
            float trail = smoothstep(0.14, 0.0, dy) * step(0.0, dy) * 0.16;
            col = mix(col, vec3(0.06, 0.52, 0.96), clamp(line * 0.82 + trail, 0.0, 0.85) * uScanActive);
          }
          if (uTransProgress > 0.02 && uTransProgress < 1.08) {
            float tLine = exp(-abs(topDown - uTransProgress) * 100.0);
            col = mix(col, vec3(0.14, 0.58, 0.98), clamp(tLine * 0.78, 0.0, 0.85));
          }
        }

        // High-contrast Suira royal-blue selection border
        vec2 bDist = max(uSelMin - vUv, vUv - uSelMax);
        float rectDist = max(bDist.x * uAspect, bDist.y);
        float border = (1.0 - smoothstep(0.0024, 0.0050, abs(rectDist))) * uBorderAlpha;
        float halo = exp(-abs(rectDist) * 70.0) * 0.24 * uBorderAlpha;
        col = mix(col, vec3(0.14, 0.45, 0.96), clamp(border, 0.0, 1.0));
        col = mix(col, vec3(0.22, 0.62, 1.0), clamp(halo, 0.0, 0.35));

        gl_FragColor = vec4(clamp(col, 0.0, 1.0), mask);
      }
    `
  });
}

/**
 * 5. Luminous Porcelain-Glass Studio Floor Shader with Vibrant Azure-Cyan Alt Shockwave
 */
export function createPorcelainFloorMaterial() {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uRippleRadius: { value: -1.0 },
      uRippleAlpha: { value: 0.0 }
    },
    vertexShader: /* glsl */`
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */`
      uniform float uTime;
      uniform float uRippleRadius;
      uniform float uRippleAlpha;
      varying vec3 vWorldPos;

      void main() {
        vec2 p = vWorldPos.xz;
        float r = length(p);

        // Crisp architectural silver-blue micro-grid on bright porcelain studio floor
        vec2 g = abs(fract(p * 0.5 - 0.5) - 0.5) / fwidth(p * 0.5);
        float line = 1.0 - min(min(g.x, g.y), 1.0);
        vec2 gMajor = abs(fract(p * 0.125 - 0.5) - 0.5) / fwidth(p * 0.125);
        float major = 1.0 - min(min(gMajor.x, gMajor.y), 1.0);

        float distFade = exp(-r * 0.048);
        vec3 base = vec3(0.955, 0.972, 0.996);
        vec3 gridTint = vec3(0.62, 0.74, 0.90);
        vec3 col = mix(base, gridTint, (line * 0.14 + major * 0.28) * distFade);

        float alpha = (0.28 + line * 0.18 + major * 0.26) * distFade;

        // Vibrant azure-cyan shockwave expanding across bright porcelain floor!
        if (uRippleAlpha > 0.001 && uRippleRadius > 0.0) {
          float dr = abs(r - uRippleRadius);
          float ring = exp(-dr * 2.1) * 1.0 + exp(-dr * 0.52) * 0.35;
          float innerWash = smoothstep(uRippleRadius, 0.0, r) * 0.18;
          vec3 waveCol = mix(vec3(0.14, 0.45, 0.96), vec3(0.06, 0.72, 0.96), smoothstep(0.0, 12.0, r));
          float waveMask = clamp((ring + innerWash) * uRippleAlpha, 0.0, 0.92);
          col = mix(col, waveCol, waveMask);
          alpha = max(alpha, waveMask * 0.85);
        }

        gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.92));
      }
    `
  });
}
