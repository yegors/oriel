/**
 * The light field: late sun through a tall window, falling on a dark plaster wall.
 *
 * One full-screen WebGL1 fragment shader draws:
 *   - the patch a tall window casts through half-open blinds, sheared as if the sun is
 *     low, its penumbra (edges and slats alike) softening with distance from the window,
 *   - leaf shadows from a tree outside: domain-warped noise, out of focus, swaying,
 *   - the wordmark carved into the wall. Its mask is drawn once per resize into a texture
 *     (sharp letters in R, a blurred copy in G); the shader lights the blurred copy's
 *     gradient as relief, so the letters are nearly invisible in the dark and stand out
 *     in raised light wherever the sun touches them,
 *   - a soft halo around the light source (the QR tile), and film grain against banding.
 *
 * The page tells it where the window is (the QR tile) and how old the current code is:
 * over a code's 60 s life the light swings and warms a little, a small sunset per code.
 *
 * Cheap by design, because the car's GPU also decodes the phone's video:
 *   - renders at half the CSS resolution (the image is soft anyway) and upscales,
 *   - caps at 30 fps, pauses when hidden or scrolled away,
 *   - stops completely (no rAF at all) during a session,
 *   - prefers-reduced-motion: one still frame per change, no animation.
 * Without WebGL the canvas hides itself and the page's CSS backdrop shows instead.
 */

const VERT = `
attribute vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
`;

const FRAG = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec2 uRes;       // drawing-buffer size, px
uniform float uTime;     // seconds
uniform float uProg;     // 0..1, age of the current code
uniform float uFade;     // 0..1, overall light level
uniform vec2 uWin;       // window (QR tile) centre, in uv
uniform float uWinH;     // window height, in uv
uniform vec2 uPatch;     // centre of the light patch, in uv
uniform float uScale;    // patch size
uniform float uLean;     // +1: light falls to the left of the window, -1: to the right
uniform sampler2D uMask; // wordmark: R sharp, G blurred
uniform float uMaskOn;   // 0 or 1
uniform float uScroll;   // page scroll, as a fraction of the buffer height

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    v += a * noise(p);
    p = p * 2.03 + vec2(17.0, 9.0);
    a *= 0.5;
  }
  return v;
}

float sdBox(vec2 p, vec2 b) {
  vec2 d = abs(p) - b;
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
}

void main() {
  vec2 uv = (gl_FragCoord.xy - 0.5 * uRes) / uRes.y;

  // The wall: neutral near-black plaster with a soft vignette.
  float vig = 1.0 - 0.5 * dot(uv * vec2(0.7, 1.0), uv * vec2(0.7, 1.0));
  vec3 col = vec3(0.040, 0.040, 0.039) * vig;

  vec3 warm = mix(vec3(1.0, 0.90, 0.76), vec3(1.0, 0.74, 0.52), uProg);

  // ---- the patch: a tall window behind half-open blinds, sheared by low sun
  vec2 p = uv - uPatch;
  float shear = mix(0.62, 0.9, uProg) * uLean;
  p.x -= p.y * shear;
  p /= uScale;
  float frame = sdBox(p, vec2(0.42, 0.5)) - 0.012;
  // Penumbra: crisp near the top (closest to the window), softer further down.
  float soft = 0.02 + 0.06 * clamp(0.5 - p.y, 0.0, 1.0);
  float lit = smoothstep(soft, -soft, frame);
  // Slats: horizontal bands of shadow that blur with the same penumbra.
  float t = abs(fract(p.y * 7.0 + uTime * 0.004) - 0.5) * 2.0;
  float e = soft * 7.0;
  float slats = smoothstep(0.8 + e, 0.56 - e, t);
  lit *= mix(1.0, slats, 0.86);

  // ---- leaves: a branch outside, out of focus, swaying in a light wind
  vec2 q = p * 1.7 + vec2(0.9, -0.4);
  q += 0.05 * vec2(sin(uTime * 0.42 + q.y * 1.7), cos(uTime * 0.31 + q.x * 1.3));
  float warp = fbm(q * 1.2 + vec2(uTime * 0.012, -uTime * 0.009));
  float n = fbm(q * 2.3 + warp * 1.4);
  // The branch reaches in from the upper corner on the far side.
  float reach = smoothstep(-0.25, 0.55, p.y - uLean * p.x * 0.8);
  float leaf = smoothstep(0.47, 0.6, n) * reach;
  lit *= 1.0 - 0.72 * leaf;

  // Light bounced off the patch onto the wall around it.
  float bounce = exp(-3.0 * max(frame, 0.0)) * 0.22;

  // ---- the source: a soft halo around the tile itself
  vec2 dw = (uv - uWin) / max(uWinH, 0.05);
  float halo = exp(-dot(dw, dw) * 1.5);

  float light = (lit * 0.13 + bounce * 0.035 + halo * 0.085) * uFade;

  // ---- the carved wordmark
  if (uMaskOn > 0.5) {
    vec2 m = vec2(gl_FragCoord.x / uRes.x, 1.0 - gl_FragCoord.y / uRes.y + uScroll);
    vec2 px = 1.5 / uRes;
    float letter = texture2D(uMask, m).r;
    float gx = texture2D(uMask, m + vec2(px.x, 0.0)).g - texture2D(uMask, m - vec2(px.x, 0.0)).g;
    float gy = texture2D(uMask, m - vec2(0.0, px.y)).g - texture2D(uMask, m + vec2(0.0, px.y)).g;
    // Sun comes from the window's side, high: light the edges that face it.
    vec2 sun = normalize(vec2(uLean, 1.1));
    float relief = dot(vec2(gx, gy), sun) * 5.0;
    // Barely there in the dark, raised and bright where the light falls.
    col += vec3(0.011) * letter * vig;
    float glow = lit + bounce * 0.25 + halo * 0.15;
    light += glow * uFade * (letter * 0.1 + max(relief, 0.0) * 0.14 - max(-relief, 0.0) * 0.06);
  }

  col += warm * max(light, 0.0);

  // Grain.
  col += (hash(gl_FragCoord.xy + fract(uTime * 7.31) * 100.0) - 0.5) * 0.013;

  gl_FragColor = vec4(col, 1.0);
}
`;

export interface LightLayout {
  /** Window (QR tile) rect, in CSS px. */
  window: DOMRect | null;
}

export interface LightOptions {
  /** Text carved into the wall along the bottom of the first screen. */
  wordmark?: string;
  /** Font family for the wordmark (load it before relayout for the real shape). */
  wordmarkFont?: string;
}

export class LightField {
  private gl: WebGLRenderingContext | null = null;
  private prog: WebGLProgram | null = null;
  private tex: WebGLTexture | null = null;
  private maskOn = false;
  private maskKey = "";
  private u: Record<string, WebGLUniformLocation | null> = {};
  private raf = 0;
  private running = false;
  private visible = true;
  private lastDraw = 0;
  private t0 = performance.now();
  private progress = 0;
  private progressTarget = 0;
  private fade = 0;
  private fadeTarget = 1;
  private scroll = 0;
  private win = { x: 0.25, y: 0.05, h: 0.4 };
  private patch = { x: 0.1, y: -0.32, s: 0.6 };
  private lean = 1;
  private readonly still = window.matchMedia("(prefers-reduced-motion: reduce)");
  private readonly scale = 0.5;

  constructor(
    private canvas: HTMLCanvasElement,
    private layout: () => LightLayout,
    private opts: LightOptions = {},
  ) {
    try {
      this.gl = canvas.getContext("webgl", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: "low-power",
        preserveDrawingBuffer: false,
      });
    } catch {
      this.gl = null;
    }
    if (!this.gl || !this.compile()) {
      this.gl = null;
      canvas.classList.add("hidden");
      document.documentElement.classList.add("no-gl");
      return;
    }
    canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.halt();
    });
    canvas.addEventListener("webglcontextrestored", () => {
      if (!this.compile()) return;
      this.maskKey = "";
      this.relayout();
      if (this.running && this.visible) this.loop();
    });
    new ResizeObserver(() => this.resize()).observe(canvas);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) this.halt();
      else if (this.running && this.visible) this.loop();
    });
  }

  get available(): boolean {
    return this.gl !== null;
  }

  start(): void {
    if (!this.gl || this.running) return;
    this.running = true;
    this.canvas.classList.remove("hidden");
    this.resize();
    this.fade = 0;
    this.fadeTarget = 1;
    if (this.visible) this.loop();
  }

  /** Stop drawing entirely (during a session the GPU belongs to the video). */
  stop(): void {
    this.running = false;
    this.halt();
  }

  /** Pause drawing while the light is scrolled out of view, without resetting it. */
  setVisible(v: boolean): void {
    if (v === this.visible) return;
    this.visible = v;
    if (!v) this.halt();
    else if (this.running && !document.hidden) this.loop();
  }

  /** How far the page has scrolled, in CSS px (the carved wordmark scrolls with it). */
  setScroll(px: number): void {
    this.scroll = px;
    if (this.running && this.still.matches) this.drawOnce();
  }

  /** Age of the current code, 0 (fresh) to 1 (expiring). */
  setProgress(p: number): void {
    this.progressTarget = Math.max(0, Math.min(1, p));
    if (this.running && this.still.matches) this.drawOnce();
  }

  /** Dim the light while there's no live code. */
  setLit(on: boolean): void {
    this.fadeTarget = on ? 1 : 0.35;
    if (this.running && this.still.matches) this.drawOnce();
  }

  /** Re-read where the window is (after layout changes or fonts loading). */
  relayout(): void {
    const rect = this.layout().window;
    const W = window.innerWidth;
    const H = window.innerHeight;
    const toUv = (x: number, y: number) => ({ x: (x - W / 2) / H, y: (H / 2 - y) / H });
    if (rect && rect.width > 0) {
      const c = toUv(rect.left + rect.width / 2, rect.top + rect.height / 2);
      const h = rect.height / H;
      this.win = { x: c.x, y: c.y, h };
      // The patch lands below the window and toward the open side of the screen, large
      // enough to reach the wordmark along the bottom.
      const s = Math.max(0.5, Math.min(0.9, h * 2.4));
      this.lean = c.x > 0 ? 1 : -1;
      this.patch = { x: c.x - this.lean * Math.max(h * 1.25, 0.28), y: c.y - Math.max(h * 1.0, 0.24), s };
    } else {
      this.lean = 1;
      this.win = { x: 0.42 * (W / H), y: 0.55, h: 0.3 };
      this.patch = { x: 0.08 * (W / H), y: -0.12, s: 0.7 };
    }
    this.drawMask();
    if (this.running && this.still.matches) this.drawOnce();
  }

  // -------------------------------------------------------------------------------------------

  /** Render the wordmark mask at buffer resolution (only when the size or font changes). */
  private drawMask(): void {
    const gl = this.gl;
    const text = this.opts.wordmark;
    if (!gl || !text) return;
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (w < 2 || h < 2) return;
    const family = this.opts.wordmarkFont ?? "serif";
    let fontReady = true;
    try {
      fontReady = !document.fonts || document.fonts.check(`100px "${family}"`);
    } catch {
      /* treat as ready */
    }
    const key = `${w}x${h}:${fontReady}`;
    if (key === this.maskKey) return;
    this.maskKey = key;

    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, w, h);
    const font = (px: number) => `400 ${px}px "${family}", Georgia, serif`;
    ctx.font = font(100);
    const m = ctx.measureText(text);
    const capH = (m.actualBoundingBoxAscent || 70) / 100;
    const pad = w * 0.035;
    // As wide as the screen allows, the letters no taller than ~40% of it, the bottom tenth cropped.
    let size = ((w - pad * 2) / m.width) * 100;
    size = Math.min(size, (h * 0.34) / capH);
    const visible = size * capH * 0.8;
    const x = (w - (m.width * size) / 100) / 2;
    const baseline = h - visible + size * capH;

    ctx.textBaseline = "alphabetic";
    ctx.font = font(size);
    ctx.globalCompositeOperation = "lighter";
    // R: the letters, crisp.
    ctx.fillStyle = "#f00";
    ctx.fillText(text, x, baseline);
    // G: a blurred copy, whose slope the shader lights as relief.
    ctx.filter = `blur(${Math.max(1, size * 0.009).toFixed(1)}px)`;
    ctx.fillStyle = "#0f0";
    ctx.fillText(text, x, baseline);
    ctx.filter = "none";

    if (!this.tex) this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.maskOn = true;
  }

  private compile(): boolean {
    const gl = this.gl;
    if (!gl) return false;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type);
      if (!s) return null;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        console.warn("lightfield shader:", gl.getShaderInfoLog(s));
        return null;
      }
      return s;
    };
    const vs = sh(gl.VERTEX_SHADER, VERT);
    const fs = sh(gl.FRAGMENT_SHADER, FRAG);
    if (!vs || !fs) return false;
    const prog = gl.createProgram();
    if (!prog) return false;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return false;
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "aPos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const names = ["uRes", "uTime", "uProg", "uFade", "uWin", "uWinH", "uPatch", "uScale", "uLean", "uMask", "uMaskOn", "uScroll"];
    for (const n of names) this.u[n] = gl.getUniformLocation(prog, n);
    // A fresh context has no texture yet.
    this.tex = null;
    this.maskOn = false;
    this.prog = prog;
    return true;
  }

  private resize(): void {
    if (!this.gl) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr * this.scale));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr * this.scale));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.relayout();
  }

  private halt(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  private loop(): void {
    this.halt();
    if (this.still.matches) {
      this.progress = this.progressTarget;
      this.fade = this.fadeTarget;
      this.drawOnce();
      return;
    }
    const tick = (now: number) => {
      this.raf = requestAnimationFrame(tick);
      if (now - this.lastDraw < 32) return; // ~30 fps
      const dt = Math.min(0.1, (now - this.lastDraw) / 1000);
      this.lastDraw = now;
      // Ease toward targets: a new code swings the light back over ~1.5 s.
      this.progress += (this.progressTarget - this.progress) * Math.min(1, dt * 2.2);
      this.fade += (this.fadeTarget - this.fade) * Math.min(1, dt * 1.6);
      this.draw(now);
    };
    this.raf = requestAnimationFrame(tick);
  }

  private drawOnce(): void {
    if (!this.gl || this.raf) return;
    if (this.still.matches) {
      this.progress = this.progressTarget;
      this.fade = this.fadeTarget;
    }
    this.draw(performance.now());
  }

  private draw(now: number): void {
    const gl = this.gl;
    if (!gl || !this.prog || gl.isContextLost()) return;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.uniform2f(this.u.uRes!, this.canvas.width, this.canvas.height);
    gl.uniform1f(this.u.uTime!, this.still.matches ? 14 : (now - this.t0) / 1000);
    gl.uniform1f(this.u.uProg!, this.progress);
    gl.uniform1f(this.u.uFade!, this.fade);
    gl.uniform2f(this.u.uWin!, this.win.x, this.win.y);
    gl.uniform1f(this.u.uWinH!, this.win.h);
    gl.uniform2f(this.u.uPatch!, this.patch.x, this.patch.y);
    gl.uniform1f(this.u.uScale!, this.patch.s);
    gl.uniform1f(this.u.uLean!, this.lean);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.uniform1i(this.u.uMask!, 0);
    gl.uniform1f(this.u.uMaskOn!, this.maskOn ? 1 : 0);
    gl.uniform1f(this.u.uScroll!, this.scroll / Math.max(1, this.canvas.clientHeight));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
