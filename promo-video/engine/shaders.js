/**
 * SUIRA Flagship Promo — Custom GLSL Cinema Shaders
 */
import * as THREE from '../../code-cinema/node_modules/three/build/three.module.js';

/**
 * 1. Filmic Cinema Post-Processing ShaderPass
 * - Velocity-driven subtle radial whip blur & chromatic aberration on fast camera moves
 * - Controlled sapphire anamorphic highlight sheen
 * - Subtle optical vignette + anti-banding micro grain
 * - Flash & fade-to-black master envelope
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
      float blurAmt = v * v * 0.012;
      float caAmt = (0.00045 + v * v * 0.0042) * smoothstep(0.18, 0.78, dist);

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

      // Subtle anamorphic horizontal cyan-sapphire flare band during hero peak moments
      if (uFlare > 0.001) {
        float horiz = exp(-abs(vUv.y - 0.5) * 26.0) * exp(-abs(vUv.x - 0.5) * 1.9);
        float core = exp(-dist * 5.2);
        col += vec3(0.28, 0.72, 1.0) * (horiz * 0.36 + core * 0.14) * uFlare;
      }

      // Smooth HDR highlight shoulder rolloff (eliminates any clipped specular color inversion!)
      col = max(col, 0.0);
      col = col / (1.0 + col * 0.22);

      // Subtle cinematic S-curve strictly on normalized [0,1] range
      vec3 sc = clamp(col, 0.0, 1.0);
      col = mix(col, sc * sc * (3.0 - 2.0 * sc), 0.08);

      // Gentle optical vignette
      float vig = 1.0 - smoothstep(0.46, 1.08, dist) * 0.38;
      col *= vig;

      // Controlled impact flash (sapphire-white)
      col += vec3(0.76, 0.90, 1.0) * uFlash * 0.65;

      // Ultra-fine filmic dither grain (prevents dark banding in H.264)
      float grain = (hash(vUv * vec2(1920.0, 1080.0) + fract(uTime * 17.3)) - 0.5) * 0.011;
      col += grain;

      col *= uFade;
      gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    }
  `
};

/**
 * 2. Rounded Glass UI Screen Shader with Live Dark↔Light Theme Morph & Fluent Light Sweep
 */
export function createGlassScreenMaterial(texDark, texLight = null) {
  return new THREE.ShaderMaterial({
    transparent: true,
    side: THREE.FrontSide,
    uniforms: {
      uTexDark: { value: texDark },
      uTexLight: { value: texLight || texDark },
      uMorph: { value: 0.0 },       // -0.25 .. 1.25 sweeping prism wipe
      uHasMorph: { value: texLight ? 1.0 : 0.0 },
      uRadius: { value: 0.024 },
      uAspect: { value: 1.87 },
      uSheenPos: { value: -0.6 },   // diagonal specular sheen sweep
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
      uniform sampler2D uTexDark;
      uniform sampler2D uTexLight;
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

        vec4 cDark = texture2D(uTexDark, vUv);
        vec4 col = cDark;

        if (uHasMorph > 0.5) {
          vec4 cLight = texture2D(uTexLight, vUv);
          float diag = vUv.x * 0.85 + (1.0 - vUv.y) * 0.15;
          float edge = smoothstep(uMorph - 0.035, uMorph + 0.035, diag);
          col = mix(cLight, cDark, edge);

          // Sleek razor-sharp refractive cyan prism curtain during theme morph
          float beam = exp(-abs(diag - uMorph) * 58.0) * smoothstep(-0.08, 0.06, uMorph) * (1.0 - smoothstep(0.98, 1.12, uMorph));
          col.rgb += vec3(0.32, 0.78, 1.0) * beam * 0.55;
        }

        // Subtle diagonal glass specular reflection sheen
        float sheenCoord = vUv.x * 0.72 + vUv.y * 0.38;
        float sheen = exp(-pow((sheenCoord - uSheenPos) * 8.5, 2.0)) * 0.14;
        col.rgb += vec3(0.75, 0.88, 1.0) * sheen;

        // Crisp 1px inner glass rim highlight
        float rim = smoothstep(-0.011, -0.001, d) * mask;
        col.rgb += vec3(0.55, 0.76, 1.0) * rim * 0.24;

        col.rgb *= uBrightness;
        gl_FragColor = vec4(col.rgb, mask * uOpacity);
      }
    `
  });
}

/**
 * 3. Live Region Capture + WinRT Offline OCR Scan + In-Place Translation Shader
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
      uTransProgress: { value: 0.0 }, // sweeps top-to-bottom revealing in-place Chinese translation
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

        // Inside/outside selection region
        bool inside = vUv.x >= uSelMin.x && vUv.x <= uSelMax.x && vUv.y >= uSelMin.y && vUv.y <= uSelMax.y;
        float topDown = 1.0 - vUv.y;

        vec4 origCol = texture2D(uTexOrig, vUv);
        vec4 transCol = texture2D(uTexTrans, vUv);

        // Smooth top-to-bottom in-place translation wipe strictly inside selection
        float tMix = inside ? smoothstep(uTransProgress + 0.04, uTransProgress - 0.04, topDown) : 0.0;
        vec3 col = mix(origCol.rgb, transCol.rgb, tMix);

        // Dim exterior softly while keeping interior 100% original crispness (Suira signature!)
        if (!inside) {
          col *= mix(1.0, 0.34, uDimAmount);
        } else {
          // WinRT Offline OCR sleek electric-cyan scan curtain
          if (uScanActive > 0.01) {
            float dy = vUv.y - uScanY;
            float line = exp(-abs(dy) * 120.0);
            float trail = smoothstep(0.14, 0.0, dy) * step(0.0, dy) * 0.18;
            col = mix(col, vec3(0.14, 0.78, 1.0), clamp(line * 0.78 + trail, 0.0, 0.85) * uScanActive);
          }
          // Subtle crisp translation wipe line
          if (uTransProgress > 0.02 && uTransProgress < 1.08) {
            float tLine = exp(-abs(topDown - uTransProgress) * 95.0);
            col = mix(col, vec3(0.22, 0.76, 1.0), clamp(tLine * 0.75, 0.0, 0.85));
          }
        }

        // Crisp high-contrast Suira blue selection frame + corner handles
        vec2 bDist = max(uSelMin - vUv, vUv - uSelMax);
        float rectDist = max(bDist.x * uAspect, bDist.y);
        float border = (1.0 - smoothstep(0.0022, 0.0046, abs(rectDist))) * uBorderAlpha;
        // Glowing outer halo on selection frame
        float halo = exp(-abs(rectDist) * 75.0) * 0.35 * uBorderAlpha;
        col = mix(col, vec3(0.24, 0.62, 1.0), clamp(border, 0.0, 1.0));
        col += vec3(0.18, 0.56, 1.0) * halo;

        // Crisp outer slab bevel highlight
        float rim = smoothstep(-0.01, -0.001, d) * mask;
        col += vec3(0.55, 0.75, 1.0) * rim * 0.22;

        gl_FragColor = vec4(col, mask);
      }
    `
  });
}

/**
 * 4. Reflective Obsidian Studio Floor Shader with Expanding Alt-Press Shockwave
 */
export function createObsidianFloorMaterial() {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uRippleRadius: { value: -1.0 },
      uRippleAlpha: { value: 0.0 },
      uAccentIntensity: { value: 1.0 }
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
      uniform float uAccentIntensity;
      varying vec3 vWorldPos;

      void main() {
        vec2 p = vWorldPos.xz;
        float r = length(p);

        // Subtle architectural micro-grid
        vec2 g = abs(fract(p * 0.5 - 0.5) - 0.5) / fwidth(p * 0.5);
        float line = 1.0 - min(min(g.x, g.y), 1.0);
        vec2 gMajor = abs(fract(p * 0.125 - 0.5) - 0.5) / fwidth(p * 0.125);
        float major = 1.0 - min(min(gMajor.x, gMajor.y), 1.0);

        float distFade = exp(-r * 0.055);
        vec3 base = vec3(0.025, 0.04, 0.085) * distFade;
        vec3 gridCol = vec3(0.18, 0.44, 0.85) * (line * 0.085 + major * 0.18) * distFade * uAccentIntensity;

        // Expanding radial shockwave triggered by Alt key impact!
        vec3 rippleCol = vec3(0.0);
        if (uRippleAlpha > 0.001 && uRippleRadius > 0.0) {
          float dr = abs(r - uRippleRadius);
          float ring = exp(-dr * 2.2) * 1.35 + exp(-dr * 0.55) * 0.35;
          float innerGlow = smoothstep(uRippleRadius, 0.0, r) * 0.16;
          rippleCol = vec3(0.22, 0.72, 1.0) * (ring + innerGlow) * uRippleAlpha;
        }

        vec3 finalCol = base + gridCol + rippleCol;
        float alpha = clamp((0.35 + line * 0.2 + major * 0.3) * distFade + length(rippleCol) * 0.6, 0.0, 0.92);
        gl_FragColor = vec4(finalCol, alpha);
      }
    `
  });
}
