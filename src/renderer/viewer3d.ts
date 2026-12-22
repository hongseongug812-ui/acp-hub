// 완성한 3D 모델(.glb) 미리보기. window.show3d(칸, 파일 내용) → 정리 함수
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

async function show3d(host: HTMLElement, data: Uint8Array): Promise<{ triangles: number; dispose: () => void }> {
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  const { scene: model, animations } = await loader.parseAsync(buf, "");
  const mixer = new THREE.AnimationMixer(model);
  if (animations[0]) mixer.clipAction(animations[0]).play();
  const clock = new THREE.Clock();

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.toneMapping = THREE.NeutralToneMapping; // 원래 색을 유지하면서 밝은 곳만 누른다
  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();
  scene.environment = env;
  scene.environmentIntensity = 0.55;

  // 크기와 상관없이 화면에 맞게 가운데로
  const box = new THREE.Box3().setFromObject(model);
  const radius = box.getSize(new THREE.Vector3()).length() / 2 || 1;
  model.position.sub(box.getCenter(new THREE.Vector3()));
  scene.add(model);
  const camera = new THREE.PerspectiveCamera(35, 1, radius / 100, radius * 100);
  camera.position.set(0.6, 0.35, 1).normalize().multiplyScalar(radius * 3.6);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.autoRotate = !matchMedia("(prefers-reduced-motion: reduce)").matches;
  controls.addEventListener("start", () => { controls.autoRotate = false; });

  let triangles = 0;
  model.traverse((o) => {
    const g = (o as THREE.Mesh).geometry;
    if (g) triangles += (g.index ? g.index.count : g.attributes.position?.count ?? 0) / 3;
  });

  host.replaceChildren(renderer.domElement);
  const resize = new ResizeObserver(() => {
    const { clientWidth: w, clientHeight: h } = host;
    if (!w || !h) return;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  });
  resize.observe(host);
  renderer.setAnimationLoop(() => {
    mixer.update(clock.getDelta());
    controls.update();
    renderer.render(scene, camera);
  });

  return {
    triangles: Math.round(triangles),
    dispose: () => {
      renderer.setAnimationLoop(null);
      mixer.stopAllAction();
      resize.disconnect();
      controls.dispose();
      env.dispose();
      model.traverse((o) => {
        const mesh = o as THREE.Mesh;
        mesh.geometry?.dispose();
        for (const m of [mesh.material ?? []].flat()) {
          for (const v of Object.values(m)) if (v instanceof THREE.Texture) v.dispose();
          m.dispose();
        }
      });
      renderer.dispose();
      renderer.forceContextLoss();
      host.replaceChildren();
    },
  };
}

(window as unknown as { show3d: typeof show3d }).show3d = show3d;
