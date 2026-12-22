/**
 * NEXUS — 미래 도시 상공의 AI 관제 공간.
 * 구름 아래로 끝없는 야경 도시가 깔리고, 하늘에 공중섬(구역)이 떠 있다.
 *   코어 스파이어(중앙) · 포지(작업) · 카운슬 돔(회의) · 아카이브(기록) · 실드 게이트(승인) · 디바이스 링크(Mac)
 * 에이전트는 AI 드론이다. 명령을 받거나 일을 시작하면 빛 궤적을 남기며 해당 섬으로 날아가고,
 * 할 일이 없으면 스파이어 주위를 돈다. Tripo로 만든 GLB(드론, 스파이어)가 있으면 그것을, 없으면 절차적 모델을 쓴다.
 */
import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";

export type Station = "core" | "session" | "council" | "gate" | "archive" | "mac";
type MemberStatus = "joining" | "idle" | "thinking" | "working" | "absent";
interface CouncilView { members: Array<{ agentId: string; name: string; status: MemberStatus }>; phase: string }
export interface AgentView { id: string; name: string; room: Station | "orbit"; status: MemberStatus | "busy" }
export interface StatusView { agentsOnline: number; agentsTotal: number; sessions: number; approvals: number; costToday: number; costLimit: number; councilPhase: string; activity: string }
export interface GitHubRepoView {
  id: number;
  name: string;
  fullName: string;
  private: boolean;
  description: string;
  homepage: string;
  htmlUrl: string;
  language: string;
  stars: number;
  commitCount: number;
  topics: string[];
  isProfileRepo?: boolean;
}

interface Isle { pos: THREE.Vector3; radius: number; color: number }
const ISLES: Record<Station, Isle> = {
  core: { pos: new THREE.Vector3(0, 0, 0), radius: 16, color: 0x65e4ff },
  session: { pos: new THREE.Vector3(-65, 3, 22), radius: 13, color: 0x55e5c3 },
  council: { pos: new THREE.Vector3(65, 3, 22), radius: 13, color: 0xb58cff },
  archive: { pos: new THREE.Vector3(-54, 14, -54), radius: 12, color: 0x8fb3ff },
  gate: { pos: new THREE.Vector3(0, -5, 63), radius: 11, color: 0xffb870 },
  mac: { pos: new THREE.Vector3(54, 14, -54), radius: 10, color: 0xff9ad2 },
};
const STATIONS = Object.keys(ISLES) as Station[];
const AGENT_COLORS = [0x65e4ff, 0xff7fa8, 0x55e5c3, 0xffb870, 0xb58cff, 0xff9ad2];

// ───────── 렌더러 ─────────
const canvas = document.createElement("canvas");
const viewport = document.getElementById("scene")!;
canvas.id = "space";
canvas.setAttribute("aria-hidden", "true");
viewport.prepend(canvas);

let renderer: THREE.WebGLRenderer | undefined;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.16;
  document.body.classList.add("has3d");
} catch {
  canvas.remove(); // WebGL을 못 쓰면 2D 화면만 쓴다
}
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(0x28345e, 0.0026);
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 3000);

let composer: EffectComposer | undefined;
if (renderer) {
  composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.23, 0.34, 0.72));
  composer.addPass(new OutputPass());
}

// 하늘은 카메라를 따라가고, 별과 행성의 방향은 월드 좌표에 고정된다.
const skyUniforms = { uTime: { value: 0 } };
const sky = new THREE.Mesh(
  new THREE.SphereGeometry(1200, 48, 24),
  new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, uniforms: skyUniforms,
    vertexShader: `
      varying vec3 vP;
      void main() {
        vP = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }`,
    fragmentShader: `
      varying vec3 vP;
      uniform float uTime;
      float hash(vec2 p) {
        vec3 q = fract(p.xyx * vec3(.1031, .1030, .0973));
        q += dot(q, q.yzx + 33.33);
        return fract((q.x + q.y) * q.z);
      }
      float noise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f*f*(3.-2.*f);
        return mix(mix(hash(i), hash(i+vec2(1,0)), f.x),
                   mix(hash(i+vec2(0,1)), hash(i+1.), f.x), f.y);
      }
      float clouds(vec2 p) {
        float n = 0., power = .5;
        for(int j = 0; j < 5; j++){
          n += power * noise(p);
          p = mat2(1.6,1.2,-1.2,1.6)*p + 5.3;
          power *= .5;
        }
        return n;
      }
      float stars(vec2 p) {
        vec2 cell = floor(p);
        float seed = hash(cell);
        vec2 offset = vec2(hash(cell+12.), hash(cell+31.))*.7+.15;
        float r = length(fract(p)-offset);
        return step(.84,seed) * exp(-r*r*560.) * (.5+.28*sin(uTime*1.5+100.*seed));
      }
      void main() {
        vec3 d = normalize(vP);
        float h = d.y;
        vec2 p = vec2(atan(d.x,-d.z),h);
        float n = clouds(d.xz*3.+vec2(h*3., h*13.+uTime*.008));
        vec3 col = mix(vec3(.005,.009,.032), vec3(.038,.056,.13), exp(-abs(h)*9.));
        vec3 dusk = mix(vec3(.075,.19,.36),vec3(.32,.12,.27),smoothstep(-.65,.45,d.x));
        col += dusk * exp(-abs(h-.015)*20.) * (.52+n);
        col += vec3(.35,.14,.10)*exp(-abs(h-.01)*65.)*smoothstep(.05,.7,d.x);
        float band = h - .13 - .13*sin(4.*d.x+1.3*d.z) - n*.18;
        col += mix(vec3(.022,.085,.19),vec3(.099,.026,.21),n)
             * exp(-band*band*75.) * n*n*1.75;
        col += smoothstep(.0,.13,h)*(stars(p*67.)+stars(p*123.)*.55);
        // 기울어진 얇은 고리가 행성의 앞과 뒤를 지나간다.
        vec3 axis = normalize(vec3(-.39,.063,-1.));
        if (dot(axis,d) > .94) {
          vec3 right = normalize(cross(axis,vec3(0,1,0)));
          vec2 q = vec2(dot(d,right),dot(d,cross(right,axis))) / .069;
          float r = length(q);
          vec2 b = mat2(.951,-.309,.309,.951)*q;
          float ring = length(b*vec2(1.,5.7));
          col += vec3(.12,.18,.48)*exp(-abs(r-1.)*6.);
          vec3 normal = vec3(q,sqrt(max(0.,1.-r*r)));
          float sun = max(0.,dot(normal,normalize(vec3(.85,.54,-.46))));
          float rim = pow(clamp(r,0.,1.),9.);
          vec3 planet = vec3(.009,.012,.052) + vec3(.092,.081,.29)*rim
                      + vec3(.34,.49,.94)*sun*(.7+.3*noise(b*vec2(5.,65.))) + vec3(.56,.73,1.)*rim*sun;
          col = mix(planet,col,smoothstep(.989,1.01,r));
          if(r>1. || b.y<0.) {
            float belt = smoothstep(1.2,1.32,ring)*(1.-smoothstep(1.73,1.92,ring));
            col += vec3(.26,.23,.55)*belt*(.43+.18*cos(73.*ring));
          }
        }
        gl_FragColor = vec4(col,1.);
      }`,
  }),
);
scene.add(sky);

// 관제 구역 바로 아래에는 낮은 건물을 두고 바깥쪽에 높은 타워를 배치한다.
const CITY_Y = -120;
{
  const rand = THREE.MathUtils.seededRandom;
  rand(914);
  const facades = [
    { top: "#3b517c", base: "#19274d", glass: "#9bd4ff", warm: "#ffd6ae", bays: 8, rows: 36 },
    { top: "#46486d", base: "#252840", glass: "#c6bdff", warm: "#ffbe93", bays: 5, rows: 27 },
    { top: "#345d73", base: "#152f48", glass: "#9ee8eb", warm: "#fff0c4", bays: 4, rows: 49 },
  ];
  const box = new THREE.BoxGeometry(1, 1, 1);
  box.translate(0, .5, 0);
  const uv = box.getAttribute("uv");
  for (let i = 8; i < 16; i++) uv.setXY(i, .5, 0); // 지붕과 바닥은 창문이 없는 색을 샘플링한다.
  const faceShades = [.86, 1, 1, .64, .96, .75];
  box.setAttribute("color", new THREE.Float32BufferAttribute(
    faceShades.flatMap(shade => Array(12).fill(shade)), 3,
  ));

  const city = facades.map((style, index) => {
    const textureCanvas = document.createElement("canvas");
    textureCanvas.width = 128;
    textureCanvas.height = 512;
    const paint = textureCanvas.getContext("2d")!;
    const wall = paint.createLinearGradient(0, 0, 0, 512);
    wall.addColorStop(0, style.top);
    wall.addColorStop(1, style.base);
    paint.fillStyle = wall;
    paint.fillRect(0, 0, 128, 512);
    const bayWidth = 128 / style.bays;
    const floorHeight = 492 / style.rows;
    for (let bay = 0; bay < style.bays; bay++) {
      const left = bay * bayWidth;
      paint.fillStyle = "#0d17366e";
      paint.fillRect(left, 0, index === 1 ? 3 : 2, 504);
      for (let floor = 0; floor < style.rows; floor++) {
        const top = 8 + floor * floorHeight;
        const lit = rand() < (floor % 7 === 0 ? .58 : .26);
        paint.fillStyle = lit ? (rand() > .22 ? style.glass : style.warm) : "#101c38";
        paint.globalAlpha = lit ? .38 + rand() * .47 : .66;
        paint.fillRect(left + 4, top, bayWidth - 7, floorHeight * (index === 2 ? .38 : .55));
        paint.globalAlpha = 1;
      }
    }
    paint.fillStyle = style.top;
    paint.fillRect(0, 504, 128, 8);
    const texture = new THREE.CanvasTexture(textureCanvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = Math.min(4, renderer?.capabilities.getMaxAnisotropy() ?? 1);
    return new THREE.InstancedMesh(box, new THREE.MeshBasicMaterial({ map: texture, vertexColors: true }), 4096);
  });
  const roofDetails = new THREE.InstancedMesh(box, new THREE.MeshBasicMaterial({ vertexColors: true }), 4096);
  const counts = city.map(() => 0);
  const block = new THREE.Object3D();
  const surface = new THREE.Color();
  const roofTint = new THREE.Color();
  const strips: number[] = [];
  const hues: number[] = [];
  function strip(x: number, y: number, z: number, dx: number, dy: number, dz: number, tint: THREE.Color) {
    strips.push(x, y, z, x + dx, y + dy, z + dz);
    hues.push(tint.r, tint.g, tint.b, tint.r, tint.g, tint.b);
  }
  function put(mesh: THREE.InstancedMesh, index: number, x: number, y: number, z: number, w: number, h: number, d: number, tint: THREE.Color) {
    block.position.set(x, y, z);
    block.scale.set(w, h, d);
    block.updateMatrix();
    mesh.setMatrixAt(index, block.matrix);
    mesh.setColorAt(index, tint);
  }
  let roofCount = 0;
  const beacons: number[] = [];
  for (let i = -28; i <= 28; i++) {
    for (let j = -28; j <= 28; j++) {
      const px = 21 * i + rand() * 4;
      const pz = 21 * j + rand() * 4;
      const radius = Math.hypot(px, pz);
      if (radius > 590 || rand() < .11) continue;
      const outerCity = THREE.MathUtils.smoothstep(radius, 165, 360);
      const style = Math.floor(rand() * city.length);
      const height = 12 + (28 + 73 * outerCity) * rand() ** 1.65;
      const width = 8 + rand() * 7;
      const depth = width * (.7 + .3 * rand());
      const roof = CITY_Y + height;
      surface.setScalar(.7 + rand() * .32);
      put(city[style], counts[style]++, px, CITY_Y, pz, width, height, depth, surface);

      if (height < 24) continue;
      roofTint.set([0x89caff, 0xc7adff, 0x85dfdc][style]);
      const left = px - width / 2 - .06, right = px + width / 2 + .06;
      const front = pz + depth / 2 + .06, back = pz - depth / 2 - .06;
      const band = roof - .65;
      strip(left, band, front, right - left, 0, 0, roofTint);
      strip(left, band, back, right - left, 0, 0, roofTint);
      strip(left, band, back, 0, 0, front - back, roofTint);
      strip(right, band, back, 0, 0, front - back, roofTint);
      if (style === 2) {
        strip(right, band, front, 0, -height * .34, 0, roofTint);
        strip(left, band, back, 0, -height * .34, 0, roofTint);
      }
      if (height > 42 && rand() < .72) {
        const capHeight = 2 + rand() * 5;
        surface.setScalar(.9);
        put(city[style], counts[style]++, px, roof, pz, width * .66, capHeight, depth * .65, surface);
        if (height > 64 && rand() < .5) {
          const mastHeight = 3 + rand() * 6;
          put(roofDetails, roofCount++, px, roof + capHeight, pz, .47, mastHeight, .47, roofTint);
          beacons.push(px, roof + capHeight + mastHeight, pz);
        }
      }
    }
  }
  city.forEach((mesh, i) => { mesh.count = counts[i]; scene.add(mesh); });
  roofDetails.count = roofCount;
  scene.add(roofDetails);

  const trim = new THREE.BufferGeometry();
  trim.setAttribute("position", new THREE.Float32BufferAttribute(strips, 3));
  trim.setAttribute("color", new THREE.Float32BufferAttribute(hues, 3));
  scene.add(new THREE.LineSegments(trim, new THREE.LineBasicMaterial({
    vertexColors: true, transparent: true, opacity: .42, depthWrite: false,
  })));
  const roofLights = new THREE.BufferGeometry();
  roofLights.setAttribute("position", new THREE.Float32BufferAttribute(beacons, 3));
  scene.add(new THREE.Points(roofLights, new THREE.PointsMaterial({ color: 0xffb5ca, size: 1.45 })));

  const ground = new THREE.Mesh(new THREE.CircleGeometry(1100, 64), new THREE.MeshBasicMaterial({ color: 0x171f3b }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = CITY_Y;
  scene.add(ground);

  const lanes: number[] = [];
  for (let i = -21; i <= 20; i++) {
    const street = 21 * i + 12;
    for (const offset of [-1.3, 1.3]) {
      const x = street + offset;
      lanes.push(-480, CITY_Y + .06, x, 480, CITY_Y + .06, x);
      lanes.push(x, CITY_Y + .06, -480, x, CITY_Y + .06, 480);
    }
  }
  const streets = new THREE.BufferGeometry();
  streets.setAttribute("position", new THREE.Float32BufferAttribute(lanes, 3));
  scene.add(new THREE.LineSegments(streets, new THREE.LineBasicMaterial({ color: 0x466283 })));

  const mist = new THREE.Mesh(new THREE.PlaneGeometry(1500, 1500), new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, uniforms: skyUniforms,
    vertexShader: `varying vec3 vP; void main(){
      vec4 world = modelMatrix*vec4(position, 1.);
      vP = world.xyz;
      gl_Position = projectionMatrix*viewMatrix*world;
    }`,
    fragmentShader: `
      uniform float uTime;
      varying vec3 vP;
      void main(){
        vec2 p = vP.xz*.018;
        float fog = .74+.16*sin(p.x + p.y*1.8 + uTime*.07)+.09*cos(p.y*5.+p.x);
        float falloff = smoothstep(0.,80.,cameraPosition.y-vP.y)*(1.-smoothstep(150.,540.,length(vP.xz)));
        gl_FragColor = vec4(mix(vec3(.068,.14,.28),vec3(.16,.10,.24),smoothstep(-4.,4.,p.x)), fog*.072*falloff);
      }`,
  }));
  mist.rotation.x = -Math.PI / 2;
  mist.position.y = -55;
  scene.add(mist);
}

// ───────── 비행 교통: 고리 차선을 도는 불빛 ─────────
const traffic: Array<{ pts: THREE.Points; speed: number }> = [];
for (let lane = 0; lane < 6; lane++) {
  const count = 120;
  const pos = new Float32Array(count * 3);
  const r = 140 + lane * 70;
  const y = -70 + lane * 9;
  for (let i = 0; i < count; i++) {
    const a = (i / count) * Math.PI * 2 + Math.random() * 0.03;
    pos.set([Math.cos(a) * r, y + Math.sin(a * 3) * 4, Math.sin(a) * r], i * 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  const pts = new THREE.Points(g, new THREE.PointsMaterial({ color: lane % 2 ? 0xff5fa2 : 0x8af4ff, size: 1.6, transparent: true, opacity: 0.9, depthWrite: false }));
  scene.add(pts);
  traffic.push({ pts, speed: (lane % 2 ? -1 : 1) * (0.02 + lane * 0.004) });
}

// ───────── 조명 ─────────
scene.add(new THREE.HemisphereLight(0xdceaff, 0x6d67d4, 1.42));
const sun = new THREE.DirectionalLight(0xbfd8ff, 1.65);
sun.position.set(-200, 300, 120);
scene.add(sun);
const backLight = new THREE.DirectionalLight(0xbe95ff, 3);
backLight.position.set(110, 70, -180);
scene.add(backLight);
const isleLights = {} as Record<Station, THREE.PointLight>;

// ───────── 재질·도구 ─────────
const hullMat = new THREE.MeshStandardMaterial({ color: 0x434b75, roughness: 0.46, metalness: 0.48 });
const deckMat = new THREE.MeshStandardMaterial({ color: 0x191f3c, roughness: 0.78, metalness: 0.32 });
const glow = (c: number, o = 1) => new THREE.MeshBasicMaterial({ color: c, transparent: o < 1, opacity: o, toneMapped: false });

function label(text: string, color: number, w = 22): THREE.Sprite {
  const c = document.createElement("canvas");
  c.width = 1024;
  c.height = 128;
  const x = c.getContext("2d")!;
  x.font = "600 56px 'SF Mono', Menlo, 'Apple SD Gothic Neo', monospace";
  x.textAlign = "center";
  x.textBaseline = "middle";
  const hex = `#${color.toString(16).padStart(6, "0")}`;
  x.strokeStyle = hex;
  x.globalAlpha = 0.7;
  x.lineWidth = 3;
  x.beginPath();
  x.moveTo(140, 110);
  x.lineTo(884, 110);
  x.stroke();
  x.globalAlpha = 1;
  x.shadowColor = hex;
  x.shadowBlur = 24;
  x.fillStyle = "#eaf9ff";
  x.fillText(text, 512, 60);
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false, fog: false }));
  s.scale.set(w, w / 8, 1);
  return s;
}

// ───────── 공중섬 ─────────
const isles = {} as Record<Station, THREE.Group>;
const isleRings = {} as Record<Station, THREE.Mesh>;
function buildIsle(st: Station) {
  const { pos, radius, color } = ISLES[st];
  const g = new THREE.Group();
  g.position.copy(pos);
  scene.add(g);
  isles[st] = g;
  // 겹쳐진 선체, 상판, 발광 레일과 하단 추진기
  function tier(top: number, bottom: number, height: number, y: number, material: THREE.Material) {
    const part = new THREE.Mesh(new THREE.CylinderGeometry(radius*top, radius*bottom, height, 32), material);
    part.position.y = y;
    g.add(part);
    return part;
  }
  const rail = glow(color);
  tier(1, 1.04, 1.6, -.1, hullMat);
  tier(1.04, 1.04, .26, -1, rail);
  tier(1.04, .82, 2.1, -2.18, hullMat);
  tier(.84, .84, .55, -3.4, deckMat);
  tier(.81, .42, 2.9, -5, hullMat);
  tier(.43, .43, .35, -6.6, rail);
  tier(.4, .18, 1.6, -7.5, deckMat);
  tier(.9, .94, .38, .88, deckMat);
  const rim = new THREE.Mesh(new THREE.RingGeometry(radius*.83, radius*.85, 64), rail);
  rim.rotation.x = -Math.PI/2;
  rim.position.y = 1.09;
  g.add(rim);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(radius*1.08, .14, 6, 96, Math.PI*1.73), rail);
  ring.rotation.x = Math.PI / 2;
  ring.position.y = .88;
  g.add(ring);
  isleRings[st] = ring;
  const fins = new THREE.InstancedMesh(new THREE.BoxGeometry(.75, 1.1, radius*.22), hullMat, 24);
  const marker = new THREE.Object3D();
  for (let i = 0; i < fins.count; i++) {
    const a = i * Math.PI / 12;
    marker.rotation.y = a;
    marker.position.set(Math.sin(a)*radius*.94, .89, Math.cos(a)*radius*.94);
    marker.updateMatrix();
    fins.setMatrixAt(i,marker.matrix);
  }
  g.add(fins);
  const thrust = new THREE.Mesh(new THREE.CylinderGeometry(radius*.26, .16, 18, 20, 1, true),
    new THREE.ShaderMaterial({
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
      uniforms: { tint: { value: new THREE.Color(color) } },
      vertexShader: `varying float v; void main(){ v = uv.y; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
      fragmentShader: `uniform vec3 tint; varying float v; void main(){ gl_FragColor = vec4(tint, .64*v*v*v); }`,
    }));
  thrust.position.y = -16.2;
  g.add(thrust);
  const l = new THREE.PointLight(color, 260, radius * 5, 1.6);
  l.position.y = radius * 0.6;
  g.add(l);
  isleLights[st] = l;
  return g;
}
for (const st of STATIONS) buildIsle(st);

// 섬 사이 빛 다리 (코어 ↔ 각 섬), 위를 흐르는 펄스
const bridges: Array<{ curve: THREE.QuadraticBezierCurve3; pulse: THREE.Mesh; st: Station }> = [];
for (const st of STATIONS.filter((s) => s !== "core")) {
  const a = ISLES.core.pos.clone().add(new THREE.Vector3(0, 1, 0));
  const b = ISLES[st].pos.clone().add(new THREE.Vector3(0, 1, 0));
  const mid = a.clone().lerp(b, 0.5).add(new THREE.Vector3(0, -5, 0));
  const curve = new THREE.QuadraticBezierCurve3(a, mid, b);
  const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 60, 0.17, 6), glow(ISLES[st].color, 0.75));
  scene.add(tube);
  const pulse = new THREE.Mesh(new THREE.SphereGeometry(0.5, 10, 8), glow(0xffffff));
  scene.add(pulse);
  bridges.push({ curve, pulse, st });
}

// ── 코어: 스파이어 (GLB 없을 때 절차적) ──
const coreGroup = new THREE.Group();
isles.core.add(coreGroup);
const spireRings: THREE.Mesh[] = [];
let spireTip: THREE.Mesh;
{
  const spire = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 3.2, 48, 6), new THREE.MeshStandardMaterial({ color: 0x9fb8d8, roughness: 0.15, metalness: 0.95 }));
  spire.position.y = 24;
  spire.name = "proceduralSpire";
  coreGroup.add(spire);
  const seam = new THREE.Mesh(new THREE.CylinderGeometry(0.65, 3.25, 48, 6, 1, true), new THREE.MeshBasicMaterial({ color: 0x65e4ff, wireframe: true, transparent: true, opacity: 0.35, toneMapped: false }));
  seam.position.y = 24;
  seam.name = "proceduralSpire";
  coreGroup.add(seam);
  spireTip = new THREE.Mesh(new THREE.SphereGeometry(7.5, 48, 32), new THREE.ShaderMaterial({
    uniforms: skyUniforms,
    vertexShader: `
      varying vec3 n; varying vec3 p;
      void main(){
        n = normalMatrix * normal;
        p = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }`,
    fragmentShader: `
      varying vec3 n; varying vec3 p; uniform float uTime;
      void main(){
        float edge = pow(1.-abs(normalize(n).z), 1.7);
        float wave = sin(p.y*3.7 + sin(p.x*.48+uTime)*3.+p.z*.51);
        vec3 col = mix(vec3(.025,.13,.72),vec3(.42,.12,.93),smoothstep(-4.,5.,p.x));
        gl_FragColor = vec4(col*.56 + vec3(.34,.75,1.) * (edge*1.5+pow(abs(wave),10.)*.38),1.);
      }`,
  }));
  spireTip.position.y = 57;
  const halo = new THREE.Mesh(new THREE.TorusGeometry(11.4, .14, 6, 96), glow(0xb5eeff));
  halo.rotation.set(Math.PI*.44, -.31, 0);
  halo.position.y = 57;
  coreGroup.add(halo);
  coreGroup.add(spireTip);
  for (let i = 0; i < 3; i++) {
    const r = new THREE.Mesh(new THREE.TorusGeometry(10 - i * 2, 0.17, 8, 100, Math.PI * 1.74), glow(0x65e4ff, 0.85));
    r.position.y = 18 + i * 9;
    r.rotation.x = Math.PI / 2;
    coreGroup.add(r);
    spireRings.push(r);
  }
}

// ── 포지: 떠 있는 홀로 스크린 군집 (작업 중 상태·코드 표시) ──
class HoloScreen {
  readonly canvas = document.createElement("canvas");
  readonly ctx: CanvasRenderingContext2D;
  readonly tex: THREE.CanvasTexture;
  constructor(w: number, h: number) {
    this.canvas.width = w;
    this.canvas.height = h;
    this.ctx = this.canvas.getContext("2d")!;
    this.tex = new THREE.CanvasTexture(this.canvas);
    this.tex.colorSpace = THREE.SRGBColorSpace;
  }
  frame(color: string) {
    const { ctx: x, canvas: c } = this;
    x.clearRect(0, 0, c.width, c.height);
    x.fillStyle = "rgba(4,18,30,0.55)";
    x.fillRect(0, 0, c.width, c.height);
    // 모서리 브래킷
    x.strokeStyle = color;
    x.lineWidth = 4;
    const k = 22;
    for (const [px, py, sx, sy] of [[4, 4, 1, 1], [c.width - 4, 4, -1, 1], [4, c.height - 4, 1, -1], [c.width - 4, c.height - 4, -1, -1]]) {
      x.beginPath();
      x.moveTo(px, py + sy * k);
      x.lineTo(px, py);
      x.lineTo(px + sx * k, py);
      x.stroke();
    }
    x.globalAlpha = 0.07;
    x.fillStyle = color;
    for (let y = 0; y < c.height; y += 5) x.fillRect(0, y, c.width, 2);
    x.globalAlpha = 1;
  }
  text(t: string, xx: number, y: number, size: number, color = "#e5f6ff", weight = 600) {
    this.ctx.font = `${weight} ${size}px 'SF Mono', Menlo, 'Apple SD Gothic Neo', monospace`;
    this.ctx.fillStyle = color;
    this.ctx.fillText(t, xx, y);
  }
  done() { this.tex.needsUpdate = true; }
}
const forgeScreens: Array<{ hs: HoloScreen; mesh: THREE.Mesh }> = [];
for (let i = 0; i < 5; i++) {
  const hs = new HoloScreen(384, 240);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(9, 5.6), new THREE.MeshBasicMaterial({ map: hs.tex, transparent: true, side: THREE.DoubleSide, toneMapped: false, depthWrite: false }));
  const a = Math.PI * (1.55 + .29 * (i - 2));
  mesh.position.set(Math.cos(a) * 8, 6 + (i % 2) * 3, Math.sin(a) * 8);
  mesh.lookAt(0, mesh.position.y, 0);
  mesh.rotateY(Math.PI);
  const frame = new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry), new THREE.LineBasicMaterial({ color: 0x54f5d4, transparent: true, opacity: .66 }));
  mesh.add(frame);
  isles.session.add(mesh);
  forgeScreens.push({ hs, mesh });
}
const anvil = new THREE.Mesh(new THREE.IcosahedronGeometry(3.3, 0), new THREE.MeshBasicMaterial({ color: 0x55e5c3, wireframe: true, toneMapped: false }));
anvil.position.y = 5;
isles.session.add(anvil);

// ── 카운슬: 측지 돔 + 빛의 원탁 ──
const dome = new THREE.Mesh(new THREE.IcosahedronGeometry(11, 2), new THREE.MeshBasicMaterial({ color: 0xb58cff, wireframe: true, transparent: true, opacity: 0.22, toneMapped: false }));
dome.scale.y = 0.75;
dome.position.y = 0.5;
isles.council.add(dome);
const roundTable = new THREE.Mesh(new THREE.TorusGeometry(5, 0.35, 12, 80), glow(0xb58cff));
roundTable.rotation.x = Math.PI / 2;
roundTable.position.y = 3;
isles.council.add(roundTable);
const councilHolo = new THREE.Mesh(new THREE.IcosahedronGeometry(1.8, 1), new THREE.MeshBasicMaterial({ color: 0xe3d6ff, wireframe: true, toneMapped: false }));
councilHolo.position.y = 5.5;
isles.council.add(councilHolo);

// ── 아카이브: 떠 있는 데이터 크리스탈 격자 ──
const crystals: THREE.Mesh[] = [];
for (let i = 0; i < 18; i++) {
  const c = new THREE.Mesh(new THREE.OctahedronGeometry(0.9 + Math.random() * 0.8, 0), new THREE.MeshStandardMaterial({ color: 0x8fb3ff, emissive: 0x3a5cff, emissiveIntensity: 0.9, roughness: 0.1, metalness: 0.3, transparent: true, opacity: 0.9 }));
  c.scale.y = 2.2;
  const a = (i / 18) * Math.PI * 2;
  const r = 3 + (i % 3) * 3;
  c.position.set(Math.cos(a) * r, 4 + (i % 4) * 1.6, Math.sin(a) * r);
  isles.archive.add(c);
  crystals.push(c);
}

// ── 실드 게이트: 육각 에너지 장벽 ──
const shieldMat = new THREE.MeshBasicMaterial({ color: 0xffb870, wireframe: true, transparent: true, opacity: 0.5, toneMapped: false });
const shield = new THREE.Mesh(new THREE.SphereGeometry(9, 12, 6, 0, Math.PI * 2, 0, Math.PI / 2), shieldMat);
isles.gate.add(shield);
const gateCore = new THREE.Mesh(new THREE.OctahedronGeometry(1.8, 0), glow(0xffb870));
gateCore.position.y = 5;
isles.gate.add(gateCore);

// ── 디바이스 링크: 안테나 + 지상(실제 Mac)으로 내려가는 빔 ──
const dish = new THREE.Mesh(new THREE.SphereGeometry(5, 32, 12, 0, Math.PI * 2, 0, Math.PI / 3.2), new THREE.MeshStandardMaterial({ color: 0xd8dcc8, roughness: 0.3, metalness: 0.7, side: THREE.DoubleSide }));
dish.rotation.x = Math.PI;
dish.position.y = 10;
isles.mac.add(dish);
const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.5, 6, 8), hullMat);
mast.position.y = 3;
isles.mac.add(mast);
const transmitter = new THREE.Mesh(new THREE.SphereGeometry(.85, 12, 12), glow(ISLES.mac.color));
transmitter.position.y = 9;
isles.mac.add(transmitter);
for (const r of [2.1, 3.8]) {
  const wave = new THREE.Mesh(new THREE.TorusGeometry(r, .11, 6, 32, Math.PI*.71), glow(ISLES.mac.color));
  wave.position.y = 9.5;
  wave.rotation.z = Math.PI*.145;
  isles.mac.add(wave);
}
const linkBeamMat = glow(0xff9ad2, 0.0);
const linkBeam = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 4, 160, 16, 1, true), linkBeamMat);
linkBeam.position.y = -80;
isles.mac.add(linkBeam);

// ───────── GitHub 저장소 스카이라인 도시 (저장소 = 건물, 커밋 1개 = 1층, 클릭해서 바로 수정) ─────────
const LANG_COLORS: Record<string, number> = {
  TypeScript: 0x4ea8ff,
  JavaScript: 0xffd866,
  Python: 0x55e5c3,
  Rust: 0xff8b5e,
  Go: 0x65e4ff,
  Swift: 0xff7fa8,
  "C#": 0xb58cff,
  "C++": 0x80a4ff,
  Java: 0xffb870,
  HTML: 0xff9f6e,
  CSS: 0xc0a6ff,
};
function repoColor(repo: GitHubRepoView, index: number): number {
  if (repo.isProfileRepo) return 0xffd866;
  return LANG_COLORS[repo.language] ?? AGENT_COLORS[index % AGENT_COLORS.length];
}

/** 1층 단위 건축 유리창 + 층간 네온 띠 텍스처 (repeat.y = 층수) */
function makeFloorTexture(colorHex: number): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 128;
  c.height = 64;
  const x = c.getContext("2d")!;
  const hex = `#${colorHex.toString(16).padStart(6, "0")}`;
  x.fillStyle = "#334669";
  x.fillRect(0, 0, 128, 64);
  x.fillStyle = hex;
  x.globalAlpha = .55;
  x.fillRect(0, 1, 128, 3);
  x.globalAlpha = 1;
  for (let i = 0; i < 3; i++) {
    const wx = 9 + i * 39;
    x.fillStyle = "#17243d";
    x.fillRect(wx, 12, 32, 39);
    x.fillStyle = i === 1 ? "#b4d7f9" : hex;
    x.globalAlpha = i === 1 ? .52 : .67;
    x.fillRect(wx + 3, 16, 26, 29);
    x.globalAlpha = 1;
    x.fillStyle = "#273653";
    x.fillRect(wx + 15, 16, 2, 29);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const FLOOR_H = 1.5;
const MAX_VISUAL_FLOORS = 42;
const REPO_BASE_Y = -30;
const REPO_SLOTS_PER_ROW = 3;
const MAX_REPO_TOWERS = 18;
const githubCityGroup = new THREE.Group();
scene.add(githubCityGroup);

interface RepoTower {
  repo: GitHubRepoView;
  group: THREE.Group;
  body: THREE.Mesh;
  wire: THREE.LineSegments;
  cap: THREE.Mesh;
  beacon: THREE.Mesh;
  padRing: THREE.Mesh;
  beam: THREE.Mesh;
  tex: THREE.CanvasTexture;
  color: number;
  width: number;
  currentFloors: number;
  targetFloors: number;
  growthFlash: number;
  basePos: THREE.Vector3;
  pinBtn: HTMLButtonElement;
  pinPoint: THREE.Vector3;
  pinWidth: number;
}
const repoTowers = new Map<string, RepoTower>();
let repoMeshes: THREE.Object3D[] = [];
let hoveredRepo: RepoTower | undefined;
let nearRepo: RepoTower | undefined;
let pickRepoHandler: (repo: GitHubRepoView) => void = () => undefined;

function rebuildRepoMeshes() {
  repoMeshes = [...repoTowers.values()].map((t) => t.body);
}

function updateRepoPinText(tw: RepoTower) {
  const floors = Math.max(0, tw.repo.commitCount ?? 0);
  const star = tw.repo.isProfileRepo ? "★ " : "";
  tw.pinBtn.textContent = `${star}${tw.repo.name} · ${floors}층`;
  tw.pinBtn.title = `${tw.repo.fullName} · ${floors}층 (${floors} 커밋) · ${tw.repo.language || "Repo"} — 클릭해서 바로 수정`;
  tw.pinBtn.hidden = false;
  tw.pinWidth = tw.pinBtn.offsetWidth || 110;
}

function setGithubRepos(repos: GitHubRepoView[]) {
  const list = (repos || []).slice(0, MAX_REPO_TOWERS);
  const keep = new Set(list.map((r) => r.fullName));
  for (const [key, tower] of repoTowers) {
    if (!keep.has(key)) {
      githubCityGroup.remove(tower.group);
      tower.pinBtn.remove();
      repoTowers.delete(key);
    }
  }

  list.forEach((repo, i) => {
    // 두 건물 구역 사이에 코어와 승인 구역을 잇는 통로를 비워 둔다.
    const side = i % 2 === 0 ? -1 : 1;
    const slot = Math.floor(i / 2);
    const row = Math.floor(slot / REPO_SLOTS_PER_ROW);
    const column = slot % REPO_SLOTS_PER_ROW;
    const basePos = new THREE.Vector3(side * (23 + column * 18 + row * 4), REPO_BASE_Y, 7 + column * 4 - row * 24);
    const floors = THREE.MathUtils.clamp(repo.commitCount || 1, 1, MAX_VISUAL_FLOORS);
    const color = repoColor(repo, i);
    const existing = repoTowers.get(repo.fullName);

    if (existing) {
      const grew = (repo.commitCount ?? 0) > (existing.repo.commitCount ?? 0);
      existing.repo = repo;
      existing.targetFloors = floors;
      existing.basePos.copy(basePos);
      existing.group.position.copy(basePos);
      if (grew) existing.growthFlash = 1.8;
      updateRepoPinText(existing);
      return;
    }

    const g = new THREE.Group();
    g.position.copy(basePos);

    const width = repo.isProfileRepo ? 5.6 : 4.2 + Math.min(2.0, Math.log2(1 + repo.stars) * 0.45);
    const pad = new THREE.Mesh(new THREE.CylinderGeometry(width * 0.95, width * 1.08, 1.2, 6), deckMat);
    pad.position.y = -0.6;
    g.add(pad);
    const padRing = new THREE.Mesh(new THREE.TorusGeometry(width * 1.06, 0.14, 8, 48), glow(color, 0.85));
    padRing.rotation.x = Math.PI / 2;
    padRing.position.y = 0.1;
    g.add(padRing);

    const tex = makeFloorTexture(color);
    tex.repeat.set(1, floors);
    const bodyGeo = new THREE.BoxGeometry(width, 1, width);
    bodyGeo.translate(0, 0.5, 0);
    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0x7f92ad,
      roughness: 0.39,
      metalness: 0.42,
      map: tex,
      emissive: new THREE.Color(color),
      emissiveMap: tex,
      emissiveIntensity: 0.36,
    });
    const body = new THREE.Mesh(bodyGeo, bodyMat);
    body.scale.y = Math.max(0.5, floors * FLOOR_H);
    body.userData.repoFullName = repo.fullName;
    g.add(body);

    const wire = new THREE.LineSegments(
      new THREE.EdgesGeometry(bodyGeo),
      new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.6, toneMapped: false }),
    );
    wire.scale.y = body.scale.y;
    g.add(wire);

    const cap = new THREE.Mesh(new THREE.BoxGeometry(width * 1.09, 0.30, width * 1.09), glow(color, 0.8));
    cap.position.y = body.scale.y + 0.15;
    const roof = new THREE.Mesh(new THREE.BoxGeometry(width * .64, .78, width * .64), deckMat);
    roof.position.y = .5;
    cap.add(roof);
    g.add(cap);

    const beacon = new THREE.Mesh(
      repo.isProfileRepo ? new THREE.TorusGeometry(width * 0.55, 0.22, 10, 48) : new THREE.OctahedronGeometry(0.95, 0),
      glow(repo.isProfileRepo ? 0xfff0a8 : color, 0.95),
    );
    if (repo.isProfileRepo) beacon.rotation.x = Math.PI / 2;
    beacon.position.y = body.scale.y + 2.4;
    g.add(beacon);

    const beam = new THREE.Mesh(new THREE.CylinderGeometry(width * 0.78, width * 0.9, 1, 16, 1, true), glow(color, 0));
    beam.position.y = body.scale.y * 0.5;
    beam.scale.y = body.scale.y + 8;
    g.add(beam);

    const pinBtn = document.createElement("button");
    pinBtn.type = "button";
    pinBtn.className = "repoPin";
    pinBtn.style.setProperty("--pin", `#${color.toString(16).padStart(6, "0")}`);
    mapLabels.append(pinBtn);

    githubCityGroup.add(g);
    const tower: RepoTower = {
      repo,
      group: g,
      body,
      wire,
      cap,
      beacon,
      padRing,
      beam,
      tex,
      color,
      width,
      currentFloors: floors,
      targetFloors: floors,
      growthFlash: 0,
      basePos,
      pinBtn,
      pinPoint: new THREE.Vector3(),
      pinWidth: 110,
    };
    pinBtn.onclick = () => pickRepoHandler(tower.repo);
    pinBtn.onpointerenter = () => highlightRepo(tower);
    pinBtn.onpointerleave = () => highlightRepo(undefined);
    updateRepoPinText(tower);
    repoTowers.set(repo.fullName, tower);
  });

  rebuildRepoMeshes();
  wake();
}

function focusRepo(fullName: string) {
  const tower = repoTowers.get(fullName);
  if (!tower) return;
  const topY = tower.basePos.y + tower.targetFloors * FLOOR_H * 0.6;
  const away = Math.atan2(tower.basePos.x, tower.basePos.z);
  flyTo({ target: new THREE.Vector3(tower.basePos.x, topY, tower.basePos.z), yaw: away + 0.35, pitch: 0.24, dist: 38 }, 1100);
}

// ── 코어 전광판 ──
const board = new HoloScreen(1024, 420);
const boardMesh = new THREE.Mesh(new THREE.PlaneGeometry(22, 9), new THREE.MeshBasicMaterial({ map: board.tex, transparent: true, side: THREE.DoubleSide, toneMapped: false, depthWrite: false }));
isles.core.add(boardMesh);
function drawBoard(s: StatusView) {
  const b = board;
  b.frame("#3fd6ff");
  b.text("NEXUS // SYSTEM", 40, 64, 34, "#65e4ff", 700);
  b.text(new Date().toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }), 760, 64, 30, "#8aa3b9", 500);
  const cells: Array<[string, string, string]> = [
    ["AGENTS", `${s.agentsOnline}/${s.agentsTotal}`, s.agentsOnline ? "#55e5c3" : "#ff93a5"],
    ["SESSIONS", String(s.sessions), "#65e4ff"],
    ["APPROVAL", String(s.approvals), s.approvals ? "#ffb870" : "#8aa3b9"],
    ["COST", `$${s.costToday.toFixed(2)}`, s.costLimit && s.costToday / s.costLimit > 0.8 ? "#ffb870" : "#e5f6ff"],
  ];
  cells.forEach(([k, v, col], i) => {
    b.text(k, 40 + i * 240, 150, 22, "#6f8ca1", 600);
    b.text(v, 40 + i * 240, 220, 58, col, 700);
  });
  b.text(s.councilPhase ? `▸ COUNCIL ${s.councilPhase}` : "▸ COUNCIL IDLE", 40, 300, 28, s.councilPhase ? "#c8b2ff" : "#4f6b80");
  b.text(`▸ ${s.activity || "STANDBY"}`, 40, 360, 28, "#a9c3d6", 500);
  b.done();
}

// ───────── 드론(에이전트) ─────────
let droneTemplate: THREE.Object3D | undefined;
interface Drone {
  id: string;
  group: THREE.Group;
  body: THREE.Object3D;
  name: THREE.Sprite;
  ring: THREE.Mesh;
  beam: THREE.Mesh;
  trail: THREE.Line;
  trailPts: THREE.Vector3[];
  color: THREE.Color;
  status: AgentView["status"];
  room: AgentView["room"];
  orbit: number; // 대기 궤도 위상
  flight?: { curve: THREE.CubicBezierCurve3; t: number; dur: number };
  anchor: THREE.Vector3;
}
const drones = new Map<string, Drone>();

function proceduralDrone(color: THREE.Color): THREE.Object3D {
  const g = new THREE.Group();
  const shell = new THREE.Mesh(new THREE.SphereGeometry(1.1, 32, 20), new THREE.MeshStandardMaterial({ color: 0xeef3f8, roughness: 0.25, metalness: 0.4 }));
  g.add(shell);
  const eye = new THREE.Mesh(new THREE.SphereGeometry(0.55, 24, 16), new THREE.MeshBasicMaterial({ color: color.clone(), toneMapped: false }));
  eye.position.z = 0.75;
  eye.scale.z = 0.5;
  g.add(eye);
  for (let i = 0; i < 4; i++) {
    const fin = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.6, 1.0), new THREE.MeshStandardMaterial({ color: 0x1b2433, metalness: 0.8, roughness: 0.3 }));
    const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
    fin.position.set(Math.cos(a) * 1.1, Math.sin(a) * 1.1, -0.3);
    fin.rotation.z = a;
    g.add(fin);
  }
  return g;
}

function slot(room: Station, index: number, total: number): THREE.Vector3 {
  const isle = ISLES[room];
  const a = (index / Math.max(1, total)) * Math.PI * 2 + 0.6;
  const r = room === "council" ? 5 : room === "core" ? 12 : isle.radius * 0.55;
  const y = room === "council" ? 4.5 : room === "core" ? 10 : 5;
  return isle.pos.clone().add(new THREE.Vector3(Math.cos(a) * r, y, Math.sin(a) * r));
}

function flyDrone(d: Drone, to: THREE.Vector3) {
  const from = d.group.position.clone();
  const dist = from.distanceTo(to);
  if (dist < 0.5) {
    d.anchor.copy(to);
    return;
  }
  const up = new THREE.Vector3(0, Math.min(30, dist * 0.35), 0);
  d.flight = { curve: new THREE.CubicBezierCurve3(from, from.clone().add(up), to.clone().add(up), to), t: 0, dur: reduced.matches ? 0.01 : Math.min(3.2, 0.8 + dist / 40) };
  d.anchor.copy(to);
}

function setAgents(list: AgentView[]) {
  const seen = new Set<string>();
  const byRoom = new Map<string, AgentView[]>();
  for (const a of list) byRoom.set(a.room, [...(byRoom.get(a.room) ?? []), a]);
  list.forEach((a, i) => {
    seen.add(a.id);
    let d = drones.get(a.id);
    if (!d) {
      const color = new THREE.Color(AGENT_COLORS[i % AGENT_COLORS.length]);
      const group = new THREE.Group();
      const body = droneTemplate ? tintClone(droneTemplate, color) : proceduralDrone(color);
      group.add(body);
      const ring = new THREE.Mesh(new THREE.TorusGeometry(1.9, 0.07, 8, 64), glow(color.getHex()));
      ring.rotation.x = Math.PI / 2;
      group.add(ring);
      const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.6, 1, 8, 1, true), glow(color.getHex(), 0));
      group.add(beam);
      const name = label(a.name, color.getHex(), 13);
      name.position.y = 3;
      group.add(name);
      const trailPts = Array.from({ length: 40 }, () => ISLES.core.pos.clone().add(new THREE.Vector3(0, 12, 0)));
      const trail = new THREE.Line(new THREE.BufferGeometry().setFromPoints(trailPts), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.7, toneMapped: false }));
      scene.add(trail);
      group.position.copy(ISLES.core.pos).add(new THREE.Vector3(0, 12, 0));
      scene.add(group);
      d = { id: a.id, group, body, name, ring, beam, trail, trailPts, color, status: a.status, room: "orbit", orbit: i * 1.7, anchor: group.position.clone() };
      drones.set(a.id, d);
    }
    const prevRoom = d.room;
    d.status = a.status;
    d.room = a.room;
    if (a.room !== "orbit") {
      const peers = byRoom.get(a.room)!;
      const target = slot(a.room, peers.indexOf(a), peers.length);
      if (prevRoom !== a.room || d.anchor.distanceTo(target) > 0.5) flyDrone(d, target);
    } else if (prevRoom !== "orbit") {
      d.flight = undefined; // 대기 궤도로 복귀: 궤도 위치로 부드럽게
    }
  });
  for (const [id, d] of drones) {
    if (!seen.has(id)) {
      scene.remove(d.group, d.trail);
      drones.delete(id);
    }
  }
  forgeAgents = list.filter((a) => a.room === "session").map((a) => ({ name: a.name, status: a.status }));
  wake();
}

// ───────── 기능 소개: 한 명이 앞에 나와 말하고 나머지는 주위를 돈다 ─────────
let tour: { speaker?: string; station: Station; stage: THREE.Vector3 } | undefined;
let tourHandler: (x: number, y: number) => void = () => undefined;

function startTour(station: Station, speaker?: string) {
  const isle = ISLES[station];
  const yaw = station === "core" ? 0 : Math.atan2(isle.pos.x, isle.pos.z) + 0.35;
  const toCamera = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
  const stage = isle.pos.clone().addScaledVector(toCamera, station === "core" ? 40 : 7).add(new THREE.Vector3(0, station === "core" ? 12 : 8, 0));
  tour = { speaker: speaker && drones.has(speaker) ? speaker : undefined, station, stage };
  follow = undefined;
  current = station;
  // 말하는 드론을 왼쪽에 두고 오른쪽은 말풍선 자리로 비운다
  const right = new THREE.Vector3(toCamera.z, 0, -toCamera.x);
  flyTo({ target: stage.clone().addScaledVector(right, 6), yaw, pitch: 0.14, dist: 30 }, 1800);
}

function endTour() {
  if (!tour) return;
  tour = undefined;
  flyTo(viewOf(current), 1600);
}

/** 소개 중인 드론의 자리. index는 말하는 드론을 뺀 순서 */
function tourSpot(d: Drone, index: number, count: number): THREE.Vector3 {
  const { stage, speaker } = tour!;
  if (d.id === speaker) return stage.clone().add(new THREE.Vector3(0, Math.sin(time * 2.4) * 0.45, 0));
  const a = time * 0.7 + (index / Math.max(1, count)) * Math.PI * 2;
  return stage.clone().add(new THREE.Vector3(Math.cos(a) * 9, 3.5 + Math.sin(time * 1.8 + index * 2) * 1.2, Math.sin(a) * 9));
}

function moveTourDrone(d: Drone, index: number, count: number, dt: number) {
  const spot = tourSpot(d, index, count);
  const far = d.group.position.distanceTo(spot) > 3;
  if (paused) d.group.position.copy(spot);
  else d.group.position.lerp(spot, 1 - Math.exp(-dt * 2.6));
  d.flight = undefined;
  if (far && !paused) {
    d.body.lookAt(spot);
    return;
  }
  d.body.lookAt(camera.position);
  if (d.id === tour!.speaker) {
    // 말하는 동안 고개를 까딱까딱
    d.body.rotateX(Math.sin(time * 5) * 0.12);
    d.body.rotateZ(Math.sin(time * 2.3) * 0.16);
  } else d.body.rotateZ(Math.sin(time * 3 + index) * 0.3);
}

function tintClone(src: THREE.Object3D, color: THREE.Color): THREE.Object3D {
  const c = src.clone(true);
  c.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    const mat = (m.material as THREE.MeshStandardMaterial).clone();
    mat.emissive = color.clone();
    mat.emissiveIntensity = 0.35;
    m.material = mat;
  });
  return c;
}

let forgeAgents: Array<{ name: string; status: string }> = [];
const codeWords = "await agent.run() → patch src/ ✓ test pass diff +12 −3 commit plan step build ok".split(" ");
function drawForge(t: number) {
  forgeScreens.forEach(({ hs }, i) => {
    const a = forgeAgents[i];
    const col = a ? "#55e5c3" : "#59baac";
    hs.frame(col);
    if (a) {
      hs.text(a.name.toUpperCase(), 20, 48, 30, "#e5f6ff", 700);
      const busy = a.status === "busy" || a.status === "working";
      hs.text(busy ? "● EXECUTING" : "○ READY", 20, 92, 24, busy ? "#ffb870" : "#55e5c3", 600);
      for (let l = 0; l < 5; l++) hs.text(`${codeWords[(Math.floor(t * (busy ? 4 : 0.5)) + l * 3 + i) % codeWords.length]} ${codeWords[(l * 5 + i) % codeWords.length]}`, 20, 132 + l * 22, 18, "#4fb3c9", 500);
    } else {
      hs.text("NODE IDLE", 20, 48, 26, "#6acacc", 700);
      for (let l = 0; l < 6; l++) hs.text("·".repeat(4 + ((l * 7 + Math.floor(t)) % 18)), 20, 90 + l * 22, 18, "#438491", 500);
    }
    hs.done();
  });
}

// ───────── Tripo GLB 불러오기 (있으면 교체) ─────────
async function loadModel(name: string): Promise<THREE.Object3D | undefined> {
  const hub = (window as unknown as { hub?: { call(m: string, ...a: unknown[]): Promise<unknown> } }).hub;
  if (!hub) return undefined;
  try {
    const data = (await hub.call("modelAsset", name)) as Uint8Array | null;
    if (!data?.byteLength) return undefined;
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    const gltf = await loader.parseAsync(buf, "");
    return gltf.scene;
  } catch (e) {
    console.warn(`[space] ${name}.glb 로드 실패, 절차적 모델 사용`, e);
    return undefined;
  }
}
function fit(obj: THREE.Object3D, height: number) {
  const box = new THREE.Box3().setFromObject(obj);
  const size = box.getSize(new THREE.Vector3());
  const s = height / Math.max(0.001, size.y);
  obj.scale.setScalar(s);
  const b2 = new THREE.Box3().setFromObject(obj);
  obj.position.y -= b2.min.y;
  const c = b2.getCenter(new THREE.Vector3());
  obj.position.x -= c.x;
  obj.position.z -= c.z;
}
void (async () => {
  const spire = await loadModel("spire");
  if (spire) {
    fit(spire, 48);
    for (const o of [...coreGroup.children]) if (o.name === "proceduralSpire") coreGroup.remove(o);
    coreGroup.add(spire);
  }
  const drone = await loadModel("drone");
  if (drone) {
    const wrap = new THREE.Group();
    fit(drone, 2.6);
    drone.position.y -= 1.3;
    wrap.add(drone);
    droneTemplate = wrap;
    for (const d of drones.values()) {
      d.group.remove(d.body);
      d.body = tintClone(wrap, d.color);
      d.group.add(d.body);
    }
  }
  wake();
})();

// ───────── 카메라: 시네마틱 궤도 + 섬으로 비행 + 자유 비행 ─────────
interface Cam { target: THREE.Vector3; yaw: number; pitch: number; dist: number }
let current: Station = "core";
const cam: Cam = { target: new THREE.Vector3(), yaw: 0, pitch: 0.2, dist: 90 };
let flight: { from: Cam; to: Cam; t0: number; dur: number } | undefined;
let exploring = false;
let orbitBeforeFlight: Cam | undefined;
let follow: string | undefined; // 따라가는 드론
const keys = new Set<string>();

function viewOf(st: Station): Cam {
  const isle = ISLES[st];
  if (st === "core") return { target: new THREE.Vector3(0, 8, 0), yaw: 0, pitch: 0.27, dist: 174 };
  const away = Math.atan2(isle.pos.x, isle.pos.z); // 코어 반대쪽에서 섬을 보면 뒤로 스파이어가 보인다
  return { target: isle.pos.clone().add(new THREE.Vector3(0, 5, 0)), yaw: away + 0.35, pitch: 0.32, dist: isle.radius * 3.2 };
}
Object.assign(cam, viewOf("core"));
const copyCam = (c: Cam): Cam => ({ target: c.target.clone(), yaw: c.yaw, pitch: c.pitch, dist: c.dist });

function flyTo(to: Cam, dur = 2200) {
  if (reduced.matches || paused) {
    Object.assign(cam, copyCam(to));
    flight = undefined;
  } else {
    const from = copyCam(cam);
    while (to.yaw - from.yaw > Math.PI) to.yaw -= Math.PI * 2;
    while (to.yaw - from.yaw < -Math.PI) to.yaw += Math.PI * 2;
    flight = { from, to, t0: performance.now(), dur };
  }
  wake();
}

function go(st: Station) {
  if (!(st in ISLES)) return;
  follow = undefined;
  if (st === current && !exploring && !flight) return;
  current = st;
  if (!exploring) flyTo(viewOf(st));
}

function camPosition(c: Cam): THREE.Vector3 {
  const cp = Math.cos(c.pitch);
  return c.target.clone().add(new THREE.Vector3(Math.sin(c.yaw) * cp * c.dist, Math.sin(c.pitch) * c.dist, Math.cos(c.yaw) * cp * c.dist));
}

const ray = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let hovered: Station | undefined;
let drag: { x: number; y: number; moved: boolean } | undefined;
let pickHandler: (st: Station) => void = () => undefined;
let roomHandler: (st: Station | undefined, customLabel?: string) => void = () => undefined;
let nearIsle: Station | undefined;

// 구역 이름은 화면에 투영해 줌과 무관하게 글자 크기와 터치 영역을 유지한다.
const mapLabels = document.getElementById("mapLabels")!;
const pins = Array.from(mapLabels.querySelectorAll<HTMLButtonElement>("button[data-room]")).map(button => {
  const st = button.dataset.room as Station;
  button.style.setProperty("--pin", "#" + ISLES[st].color.toString(16).padStart(6, "0"));
  button.onclick = () => pickHandler(st);
  button.onpointerenter = () => highlight(st);
  button.onpointerleave = () => highlight(undefined);
  return { st, button, point: new THREE.Vector3(), width: 0 };
});

function highlightRepo(tw: RepoTower | undefined) {
  if (hoveredRepo === tw) return;
  hoveredRepo = tw;
  if (tw) {
    hovered = undefined;
    for (const pin of pins) pin.button.classList.remove("aimed");
  }
  for (const t of repoTowers.values()) t.pinBtn.classList.toggle("aimed", t === tw);
  canvas.style.cursor = tw || hovered ? "pointer" : "grab";
  wake();
}

function highlight(st: Station | undefined) {
  if (hovered === st) return;
  hovered = st;
  if (st) highlightRepo(undefined);
  canvas.style.cursor = st || hoveredRepo ? "pointer" : "grab";
  for (const pin of pins) pin.button.classList.toggle("aimed", pin.st === st);
  wake();
}

function placeLabels() {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  const orb = spireTip.getWorldPosition(new THREE.Vector3()).project(camera);
  const orbX = (orb.x + 1) * width / 2, orbY = (1 - orb.y) * height / 2;
  const focal = height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
  const placed: { x: number; y: number; width: number }[] = [];
  for (const pin of pins) {
    const { st, button, point } = pin;
    point.copy(isles[st].position);
    point.y += st === "gate" ? 4 : 15;
    point.project(camera);
    const pixelRadius = ISLES[st].radius * focal / camera.position.distanceTo(isles[st].position);
    let x = Math.round((point.x + 1) * width / 2);
    let y = Math.round((1 - point.y) * height / 2);
    if (st === "gate" || (Math.abs(x-orbX) < pin.width/2+30 && Math.abs(y-18-orbY) < 50)) {
      const side = st === "gate" ? (x > width*.65 ? -1 : 1) : (x < orbX ? -1 : 1);
      x += Math.round(side * (pixelRadius + pin.width / 2 + 9));
    } else {
      y -= 18;
    }
    const outside = point.z < -1 || point.z > 1 || x < pin.width/2+4 || x > width-pin.width/2-4 ||
      y < 17 || y > height - (exploring ? 92 : 16) || (!exploring && y < 62 && (x < 132 || x > width-181));
    const overlap = placed.some(p => Math.abs(p.y-y) < 33 && Math.abs(p.x-x) < (pin.width+p.width)/2+6);
    const hide = outside || overlap || !!follow;
    if (button.hidden !== hide) button.hidden = hide;
    if (button.hidden) continue;
    button.style.transform = `translate(${x}px,${y}px) translate(-50%,-50%)`;
    placed.push({ x, y, width: pin.width });
  }
  const sortedTowers = [...repoTowers.values()].sort((a, b) => (b === hoveredRepo ? 1 : 0) - (a === hoveredRepo ? 1 : 0) || b.targetFloors - a.targetFloors);
  for (const tw of sortedTowers) {
    const p = tw.pinPoint;
    p.copy(tw.group.position);
    p.y += tw.currentFloors * FLOOR_H + 4.4;
    p.project(camera);
    const x = Math.round((p.x + 1) * width / 2);
    const y = Math.round((1 - p.y) * height / 2);
    const pw = tw.pinWidth || 100;
    const outside = p.z < -1 || p.z > 1 || x < pw / 2 + 4 || x > width - pw / 2 - 4 ||
      y < 18 || y > height - (exploring ? 92 : 39) || (!exploring && y < 60 && (x < 132 || x > width - 260));
    const overlap = tw !== hoveredRepo && placed.some((q) => Math.abs(q.y - y) < 26 && Math.abs(q.x - x) < (pw + q.width) / 2 + 4);
    const hide = outside || overlap || !!follow;
    if (tw.pinBtn.hidden !== hide) tw.pinBtn.hidden = hide;
    if (tw.pinBtn.hidden) continue;
    tw.pinBtn.style.transform = `translate(${x}px,${y}px) translate(-50%,-50%)`;
    placed.push({ x, y, width: pw });
  }
}

document.getElementById("resetView")!.onclick = () => {
  follow = undefined;
  current = "core";
  flyTo(viewOf(current), 620);
};

function repoAt(clientX: number, clientY: number): RepoTower | undefined {
  if (!repoMeshes.length) return undefined;
  const rect = canvas.getBoundingClientRect();
  pointer.set(((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1, 1 - ((clientY - rect.top) / Math.max(1, rect.height)) * 2);
  ray.setFromCamera(pointer, camera);
  const hits = ray.intersectObjects(repoMeshes, false);
  const fullName = hits[0]?.object?.userData?.repoFullName as string | undefined;
  return fullName ? repoTowers.get(fullName) : undefined;
}

function isleAt(clientX: number, clientY: number): Station | undefined {
  const rect = canvas.getBoundingClientRect();
  pointer.set(((clientX - rect.left) / rect.width) * 2 - 1, 1 - ((clientY - rect.top) / rect.height) * 2);
  ray.setFromCamera(pointer, camera);
  let best: { st: Station; d: number } | undefined;
  for (const st of STATIONS) {
    const c = isles[st].position.clone().add(new THREE.Vector3(0, 3, 0));
    const along = c.clone().sub(ray.ray.origin).dot(ray.ray.direction);
    if (along <= 0) continue;
    if (ray.ray.distanceToPoint(c) < ISLES[st].radius * 1.1 && (!best || along < best.d)) best = { st, d: along };
  }
  return best?.st;
}

canvas.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  drag = { x: e.clientX, y: e.clientY, moved: false };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener("pointermove", (e) => {
  if (!drag) {
    const tw = repoAt(e.clientX, e.clientY);
    if (tw) { highlightRepo(tw); return; }
    highlightRepo(undefined);
    return highlight(isleAt(e.clientX, e.clientY));
  }
  const dx = e.clientX - drag.x;
  const dy = e.clientY - drag.y;
  if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
  drag.moved = true;
  drag.x = e.clientX;
  drag.y = e.clientY;
  highlight(undefined);
  highlightRepo(undefined);
  flight = undefined;
  follow = undefined;
  cam.yaw -= dx * .005;
  cam.pitch = exploring
    ? THREE.MathUtils.clamp(cam.pitch - dy * .003, -1.3, 1.3)
    : THREE.MathUtils.clamp(cam.pitch + dy * .004, -.12, 1.25);
  wake();
});
canvas.addEventListener("pointerleave", () => { highlight(undefined); highlightRepo(undefined); });
canvas.addEventListener("lostpointercapture", () => { drag = undefined; });
canvas.addEventListener("pointerup", (e) => {
  if (!drag) return;
  const clicked = !drag.moved;
  drag = undefined;
  canvas.releasePointerCapture(e.pointerId);
  if (clicked) {
    const tw = repoAt(e.clientX, e.clientY);
    if (tw) { pickRepoHandler(tw.repo); return; }
    const st = isleAt(e.clientX, e.clientY);
    if (st) pickHandler(st);
  }
});
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  flight = undefined;
  follow = undefined;
  if (exploring) {
    const fwd = new THREE.Vector3(-Math.sin(cam.yaw) * Math.cos(cam.pitch), Math.sin(cam.pitch), -Math.cos(cam.yaw) * Math.cos(cam.pitch));
    cam.target.addScaledVector(fwd, -e.deltaY * .08);
    clampFlight();
  } else {
    cam.dist = THREE.MathUtils.clamp(cam.dist * Math.exp(e.deltaY * .0014), 27, 275);
  }
  wake();
}, { passive: false });

function clampFlight() {
  cam.target.clampLength(0, 400);
  cam.target.y = THREE.MathUtils.clamp(cam.target.y, -60, 160);
}
addEventListener("keydown", (e) => {
  if (!exploring || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === "enter" && nearRepo && !(e.target instanceof HTMLButtonElement && mapLabels.contains(e.target))) {
    e.preventDefault();
    pickRepoHandler(nearRepo.repo);
    return;
  }
  if (k === "enter" && nearIsle && !(e.target instanceof HTMLButtonElement && mapLabels.contains(e.target))) {
    e.preventDefault();
    pickHandler(nearIsle);
    return;
  }
  if (["w", "a", "s", "d", "q", "e", " ", "shift", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(k)) {
    keys.add(k);
    e.preventDefault();
    wake();
  }
});
addEventListener("keyup", (e) => keys.delete(e.key.toLowerCase()));
addEventListener("blur", () => keys.clear());

/** 자유 비행: 1인칭 비행선 시점 */
function setExplore(on: boolean) {
  if (exploring === on) return;
  exploring = on;
  follow = undefined;
  keys.clear();
  drag = undefined;
  highlight(undefined);
  flight = undefined;
  if (renderer) {
    if (on) document.body.prepend(canvas, mapLabels);
    else viewport.prepend(canvas, mapLabels);
    resize();
  }
  if (on) {
    // 궤도 카메라의 눈 위치와 방향을 그대로 1인칭으로 변환한다.
    orbitBeforeFlight = copyCam(cam);
    cam.target.copy(camPosition(cam));
    cam.pitch *= -1;
    cam.dist = 0;
  } else {
    nearIsle = undefined;
    roomHandler(undefined);
    Object.assign(cam, orbitBeforeFlight || viewOf(current));
    orbitBeforeFlight = undefined;
  }
}

/** 얼굴 위치에 따라 시점이 살짝 따라 움직인다 */
const look = { x: 0, y: 0 };
const lookGoal = { x: 0, y: 0 };

/** 손짓으로 돌리기 (라디안) */
function orbitBy(yaw: number, pitch: number) {
  if (tour) return;
  flight = undefined;
  follow = undefined;
  cam.yaw += yaw;
  cam.pitch = exploring ? THREE.MathUtils.clamp(cam.pitch - pitch, -1.3, 1.3) : THREE.MathUtils.clamp(cam.pitch + pitch, -0.12, 1.25);
  wake();
}

/** 손짓으로 확대 (1보다 작으면 가까이) */
function zoomBy(factor: number) {
  if (tour || exploring) return;
  flight = undefined;
  follow = undefined;
  cam.dist = THREE.MathUtils.clamp(cam.dist * factor, 27, 275);
  wake();
}

/** 특정 드론을 카메라가 따라간다 (명령 직후 연출) */
function followAgent(id: string, seconds = 3.5) {
  if (exploring || reduced.matches || !drones.has(id)) return;
  follow = id;
  followUntil = performance.now() + seconds * 1000;
  wake();
}
let followUntil = 0;

let approval = false;
let busy = false;
let macActive = 0;
function resize() {
  if (!renderer) return;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  canRender = width > 0 && height > 0;
  if (!canRender) return;
  for (const pin of pins) pin.button.hidden = false;
  for (const pin of pins) pin.width = pin.button.offsetWidth;
  for (const tw of repoTowers.values()) { tw.pinBtn.hidden = false; tw.pinWidth = tw.pinBtn.offsetWidth || 105; }
  const density = Math.min(2, devicePixelRatio, Math.sqrt(2300000 / (width * height)));
  renderer.setPixelRatio(density);
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  const fit = Math.max(1, 1.42 / camera.aspect);
  camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(Math.PI * 48 / 360) * fit));
  camera.updateProjectionMatrix();
  composer?.setPixelRatio(density);
  composer?.setSize(width, height);
  wake();
}

let councilPhase = "";
let status: StatusView | undefined;
let lastTex = -1;
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
let raf = 0;
let canRender = false;
let paused = reduced.matches;
let last = performance.now();
let time = 0;

function frame(now: number) {
  raf = 0;
  if (!renderer || !canRender) return;
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  const animate = !paused && !document.hidden;
  if (animate) time += dt;
  skyUniforms.uTime.value = time;

  // 카메라
  let lift = 0;
  if (flight) {
    const k = THREE.MathUtils.clamp((now - flight.t0) / flight.dur, 0, 1);
    const e = ease(k);
    cam.target.lerpVectors(flight.from.target, flight.to.target, e);
    cam.yaw = THREE.MathUtils.lerp(flight.from.yaw, flight.to.yaw, e);
    cam.pitch = THREE.MathUtils.lerp(flight.from.pitch, flight.to.pitch, e);
    cam.dist = THREE.MathUtils.lerp(flight.from.dist, flight.to.dist, e);
    if (!exploring) lift = Math.sin(Math.PI * k) * Math.min(40, flight.from.target.distanceTo(flight.to.target) * 0.3);
    if (k >= 1) flight = undefined;
  }
  if (follow && (!drones.has(follow) || performance.now() > followUntil)) {
    follow = undefined;
    flyTo(viewOf(current), 1600);
  }
  if (exploring && !flight && keys.size) {
    const speed = (keys.has("shift") ? 90 : 35) * dt;
    const fwd = new THREE.Vector3(-Math.sin(cam.yaw) * Math.cos(cam.pitch), Math.sin(cam.pitch), -Math.cos(cam.yaw) * Math.cos(cam.pitch));
    const right = new THREE.Vector3(Math.cos(cam.yaw), 0, -Math.sin(cam.yaw));
    if (keys.has("w") || keys.has("arrowup")) cam.target.addScaledVector(fwd, speed);
    if (keys.has("s") || keys.has("arrowdown")) cam.target.addScaledVector(fwd, -speed);
    if (keys.has("d")) cam.target.addScaledVector(right, speed);
    if (keys.has("a")) cam.target.addScaledVector(right, -speed);
    if (keys.has(" ")) cam.target.y += speed;
    if (keys.has("arrowleft") || keys.has("q")) cam.yaw += 1.6 * dt;
    if (keys.has("arrowright") || keys.has("e")) cam.yaw -= 1.6 * dt;
    clampFlight();
  }
  if (exploring) {
    let nearR: RepoTower | undefined;
    let nearestDistance = 10;
    for (const tw of repoTowers.values()) {
      const height = tw.currentFloors * FLOOR_H;
      const dy = Math.max(tw.basePos.y - cam.target.y, cam.target.y - tw.basePos.y - height, 0);
      const distance = Math.hypot(cam.target.x - tw.basePos.x, dy, cam.target.z - tw.basePos.z);
      if (distance < nearestDistance) {
        nearR = tw;
        nearestDistance = distance;
      }
    }
    const near = nearR ? undefined : STATIONS.find((st) => cam.target.distanceTo(ISLES[st].pos) < ISLES[st].radius * 2.2);
    if (nearR !== nearRepo || near !== nearIsle) {
      nearRepo = nearR;
      nearIsle = near;
      if (nearR) roomHandler(undefined, `🏢 ${nearR.repo.name} (${nearR.repo.commitCount}층 · ${nearR.repo.commitCount} 커밋) · Enter 수정`);
      else roomHandler(near);
    }
  }

  if (follow) {
    const d = drones.get(follow)!;
    const p = d.group.position;
    camera.position.lerp(p.clone().add(new THREE.Vector3(10, 7, 14)), 0.06);
    camera.lookAt(p);
  } else if (exploring && cam.dist < 1) {
    camera.position.copy(cam.target);
    const dir = new THREE.Vector3(-Math.sin(cam.yaw) * Math.cos(cam.pitch), Math.sin(cam.pitch), -Math.cos(cam.yaw) * Math.cos(cam.pitch));
    camera.lookAt(cam.target.clone().add(dir));
  } else {
    look.x += (lookGoal.x - look.x) * Math.min(1, dt * 5);
    look.y += (lookGoal.y - look.y) * Math.min(1, dt * 5);
    const pos = camPosition({ ...cam, yaw: cam.yaw + look.x, pitch: cam.pitch + look.y });
    pos.y += lift;
    camera.position.copy(pos);
    camera.lookAt(cam.target);
  }

  sky.position.copy(camera.position);

  // 섬
  STATIONS.forEach((st, i) => {
    const g = isles[st];
    g.position.y = ISLES[st].pos.y + Math.sin(time * 0.5 + i * 1.3) * 0.8;
    const focus = st === current || st === hovered || st === nearIsle;
    isleRings[st].rotation.z = time * (focus ? 0.6 : 0.2);
    isleRings[st].scale.setScalar(st === hovered ? 1.085 : 1);
    isleLights[st].intensity = THREE.MathUtils.lerp(isleLights[st].intensity, focus ? 275 : 138, 0.08);
  });
  bridges.forEach((b, i) => {
    const t = (time * 0.18 + i * 0.21) % 1;
    b.pulse.position.copy(b.curve.getPoint(b.st === "gate" && approval ? 1 - t : t));
  });
  for (const tr of traffic) tr.pts.rotation.y = time * tr.speed;

  // 코어
  const spd = busy ? 2.5 : 1;
  spireRings.forEach((r, i) => {
    r.rotation.z = time * (0.3 + i * 0.12) * spd * (i % 2 ? -1 : 1);
    r.position.y = 18 + i * 9 + Math.sin(time * 0.8 + i) * 0.8;
  });
  spireTip.rotation.y = time * 0.19 * spd;
  spireTip.scale.setScalar(1 + Math.sin(time * 2.4 * spd) * 0.045);
  const nearCore = exploring && camera.position.distanceTo(ISLES.core.pos) < 100;
  if (nearCore && !boardMesh.visible) lastTex = -1;
  boardMesh.visible = nearCore;
  if (boardMesh.visible) {
    boardMesh.position.set(0, 28, 0);
    const side = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
    boardMesh.position.addScaledVector(side, 19);
    boardMesh.quaternion.copy(camera.quaternion);
  }

  // 구역 애니메이션
  anvil.rotation.y = time * (busy ? 1.6 : 0.3);
  anvil.rotation.x = time * 0.4;
  forgeScreens.forEach(({ mesh }, i) => (mesh.position.y = 6 + (i % 2) * 3 + Math.sin(time + i) * 0.4));
  const councilOn = councilPhase && !["done", "failed", "cancelled"].includes(councilPhase);
  dome.rotation.y = time * 0.05;
  (dome.material as THREE.MeshBasicMaterial).opacity = councilOn ? 0.35 + Math.sin(time * 3) * 0.08 : 0.18;
  councilHolo.rotation.y = time * (councilOn ? 1.6 : 0.3);
  crystals.forEach((c, i) => {
    c.rotation.y = time * (0.3 + (i % 5) * 0.1);
    c.position.y = 4 + (i % 4) * 1.6 + Math.sin(time * 0.9 + i) * 0.4;
  });
  shield.rotation.y = time * (approval ? 0.9 : 0.15);
  shieldMat.color.setHex(approval ? 0xffb870 : 0xc27a47);
  shieldMat.opacity = approval ? 0.74 + Math.sin(time * 6) * 0.15 : 0.36;
  gateCore.scale.setScalar(approval ? 1.2 + Math.sin(time * 6) * 0.2 : 0.8);
  macActive = Math.max(0, macActive - dt);
  dish.rotation.z = Math.sin(time * 0.4) * 0.2;
  linkBeamMat.opacity = macActive > 0 ? 0.35 + Math.sin(time * 14) * 0.1 : 0.04;

  // 드론
  const others = tour ? [...drones.keys()].filter((id) => id !== tour!.speaker) : [];
  for (const d of drones.values()) {
    if (tour) {
      moveTourDrone(d, others.indexOf(d.id), others.length, dt);
    } else if (d.flight) {
      d.flight.t = Math.min(1, d.flight.t + dt / d.flight.dur);
      const t = ease(d.flight.t);
      const p = d.flight.curve.getPoint(t);
      const tangent = d.flight.curve.getTangent(Math.min(0.999, t + 0.01));
      d.group.position.copy(p);
      d.body.lookAt(p.clone().add(tangent));
      if (d.flight.t >= 1) d.flight = undefined;
    } else if (d.room === "orbit") {
      d.orbit += dt * 0.25;
      const target = new THREE.Vector3(Math.cos(d.orbit) * 22, 14 + Math.sin(d.orbit * 2) * 4, Math.sin(d.orbit) * 22);
      d.group.position.lerp(target, 0.04);
      d.body.lookAt(target.clone().add(new THREE.Vector3(-Math.sin(d.orbit), 0, Math.cos(d.orbit))));
    } else {
      const isleY = isles[d.room].position.y - ISLES[d.room].pos.y;
      d.group.position.lerp(d.anchor.clone().add(new THREE.Vector3(0, isleY + Math.sin(time * 2 + d.orbit) * 0.3, 0)), 0.1);
      d.body.lookAt(isles[d.room].position.clone().setY(d.group.position.y));
    }
    d.name.visible = camera.position.distanceToSquared(d.group.position) < 80 ** 2;
    // 궤적
    d.trailPts.pop();
    d.trailPts.unshift(d.group.position.clone());
    (d.trail.geometry as THREE.BufferGeometry).setFromPoints(d.trailPts);
    const ringMat = d.ring.material as THREE.MeshBasicMaterial;
    const beamMat = d.beam.material as THREE.MeshBasicMaterial;
    d.ring.rotation.z = time * 2;
    if (d.status === "absent") {
      ringMat.color.setHex(0x2a3a48);
      beamMat.opacity = 0;
      continue;
    }
    ringMat.color.copy(d.color);
    const working = d.status === "working" || d.status === "busy";
    const pulse = d.status === "thinking" ? 1 + Math.sin(time * 7) * 0.25 : working ? 1.15 : 1;
    d.ring.scale.setScalar(pulse);
    // 작업 중이면 섬 중심으로 에너지 빔
    if (working && d.room !== "orbit" && !d.flight) {
      const center = isles[d.room].position.clone().add(new THREE.Vector3(0, 2, 0));
      const local = center.clone().sub(d.group.position);
      const len = local.length();
      d.beam.scale.set(1, len, 1);
      d.beam.position.copy(local.clone().multiplyScalar(0.5));
      d.beam.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), local.normalize());
      beamMat.opacity = 0.55 + Math.sin(time * 12) * 0.2;
    } else beamMat.opacity = 0;
  }

  // GitHub 저장소 스카이라인 건물 (커밋 1개 = 1층 성장 + 호버 하이라이트 + 상승 에너지 빔)
  let repoGrowing = false;
  for (const tw of repoTowers.values()) {
    if (Math.abs(tw.targetFloors - tw.currentFloors) > 0.01) {
      tw.currentFloors = THREE.MathUtils.lerp(tw.currentFloors, tw.targetFloors, Math.min(1, dt * 4.5));
      repoGrowing = true;
    } else {
      tw.currentFloors = tw.targetFloors;
    }
    const h = Math.max(0.8, tw.currentFloors * FLOOR_H);
    tw.body.scale.y = h;
    tw.wire.scale.y = h;
    tw.tex.repeat.y = Math.max(1, tw.currentFloors);
    tw.cap.position.y = h + 0.15;
    tw.beacon.position.y = h + 2.4 + Math.sin(time * 2.2 + tw.basePos.x) * 0.35;
    tw.beacon.rotation.y = time * 1.1;

    const active = tw === hoveredRepo || tw === nearRepo;
    tw.padRing.rotation.z = time * (active ? 1.5 : 0.35);
    const mat = tw.body.material as THREE.MeshStandardMaterial;
    mat.emissiveIntensity = THREE.MathUtils.lerp(mat.emissiveIntensity, active ? .94 : .36, 0.14);
    (tw.wire.material as THREE.LineBasicMaterial).opacity = active ? .86 : .38;

    if (tw.growthFlash > 0.01) {
      tw.growthFlash = Math.max(0, tw.growthFlash - dt * 1.0);
      tw.beam.scale.y = h + 14;
      tw.beam.position.y = (h + 14) * 0.5;
      (tw.beam.material as THREE.MeshBasicMaterial).opacity = Math.min(.22, tw.growthFlash * .17);
      repoGrowing = true;
    } else {
      (tw.beam.material as THREE.MeshBasicMaterial).opacity = active ? .075 : 0;
      tw.beam.scale.y = h + 4;
      tw.beam.position.y = (h + 4) * 0.5;
    }
  }

  if (time - lastTex > 0.25 || lastTex < 0) {
    lastTex = time;
    drawForge(time);
    if (status && boardMesh.visible) drawBoard(status);
  }
  camera.updateMatrixWorld();
  placeLabels();
  if (tour) {
    // 까딱이는 드론이 아니라 서 있는 자리를 기준으로 해야 말풍선 버튼이 흔들리지 않는다
    const at = tour.stage.clone().project(camera);
    tourHandler(((at.x + 1) * canvas.clientWidth) / 2, ((1 - at.y) * canvas.clientHeight) / 2);
  }
  if (composer) composer.render();
  else renderer.render(scene, camera);
  const moving = [...drones.values()].some((d) => d.flight);
  if (animate || flight || moving || follow || repoGrowing || (exploring && keys.size)) raf = requestAnimationFrame(frame);
}

function wake() {
  if (!raf && renderer && canRender) {
    last = performance.now();
    raf = requestAnimationFrame(frame);
  }
}
document.addEventListener("visibilitychange", wake);
reduced.addEventListener("change", wake);
if (renderer) new ResizeObserver(resize).observe(canvas);
resize();

declare global {
  interface Window {
    space: {
      go(station: Station): void;
      setCouncil(view: CouncilView | null): void;
      setAgents(list: AgentView[]): void;
      setGithubRepos(repos: GitHubRepoView[]): void;
      focusRepo(fullName: string): void;
      followAgent(id: string, seconds?: number): void;
      setApproval(on: boolean): void;
      setBusy(on: boolean): void;
      setStatus(s: StatusView): void;
      macPulse(seconds?: number): void;
      setExplore(on: boolean): void;
      setPaused(on: boolean): void;
      startTour(station: Station, speaker?: string): void;
      endTour(): void;
      /** 소개 중인 드론의 화면 위치 (3D 화면 왼쪽 위 기준 px) */
      onTour(handler: (x: number, y: number) => void): void;
      orbitBy(yaw: number, pitch: number): void;
      zoomBy(factor: number): void;
      setLook(x: number, y: number): void;
      onPick(handler: (station: Station) => void): void;
      onPickRepo(handler: (repo: GitHubRepoView) => void): void;
      onRoom(handler: (station: Station | undefined, customLabel?: string) => void): void;
      readonly station: Station;
      readonly exploring: boolean;
    };
  }
}

window.space = {
  go,
  setCouncil(view) { councilPhase = view?.phase ?? ""; wake(); },
  setAgents,
  setGithubRepos,
  focusRepo,
  followAgent,
  setApproval(on) { approval = on; wake(); },
  setBusy(on) { busy = on; wake(); },
  setStatus(s) { status = s; lastTex = -1; wake(); },
  macPulse(seconds = 4) { macActive = seconds; wake(); },
  setExplore,
  setPaused(on) { paused = on; wake(); },
  startTour,
  endTour,
  onTour(handler) { tourHandler = handler; },
  orbitBy,
  zoomBy,
  setLook(x, y) { lookGoal.x = x; lookGoal.y = y; wake(); },
  onPick(handler) { pickHandler = handler; },
  onPickRepo(handler) { pickRepoHandler = handler; },
  onRoom(handler) { roomHandler = handler; },
  get station() { return current; },
  get exploring() { return exploring; },
};
