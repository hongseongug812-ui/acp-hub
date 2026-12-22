import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** 손·얼굴 인식 모델. 구글 공식 주소에서 한 번 받아 두고, 내용이 정해진 값과 다르면 쓰지 않는다. */
export interface GestureModel {
  url: string;
  sha256: string;
}

export const GESTURE_MODELS: Record<string, GestureModel> = {
  hand: {
    url: "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
    sha256: "fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1",
  },
  face: {
    url: "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
    sha256: "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff",
  },
};

export class GestureAssets {
  private pending?: Promise<void>;

  constructor(private readonly dir: string, private readonly models = GESTURE_MODELS) {}

  ready(): boolean {
    return Object.keys(this.models).every((name) => fs.existsSync(this.file(name)));
  }

  download(): Promise<void> {
    return (this.pending ??= this.fetchAll().finally(() => {
      this.pending = undefined;
    }));
  }

  read(name: string): Buffer {
    if (!Object.hasOwn(this.models, name)) throw new Error(`알 수 없는 모델입니다: ${name}`);
    return fs.readFileSync(this.file(name));
  }

  private file(name: string) {
    return path.join(this.dir, `${name}.task`);
  }

  private async fetchAll() {
    fs.mkdirSync(this.dir, { recursive: true });
    for (const [name, model] of Object.entries(this.models)) {
      if (fs.existsSync(this.file(name))) continue;
      const res = await fetch(model.url, { signal: AbortSignal.timeout(180_000) });
      if (!res.ok) throw new Error(`인식 모델을 받지 못했습니다 (HTTP ${res.status})`);
      const data = Buffer.from(await res.arrayBuffer());
      if (createHash("sha256").update(data).digest("hex") !== model.sha256) throw new Error("받은 인식 모델이 확인된 파일과 달라 사용하지 않았습니다.");
      const temp = `${this.file(name)}.part`;
      fs.writeFileSync(temp, data);
      fs.renameSync(temp, this.file(name));
    }
  }
}
