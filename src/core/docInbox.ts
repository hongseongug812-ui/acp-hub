import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import type { HybridBrain } from "./brain.js";
import { matchesDenyPath } from "./policy.js";
import { readJson, writeJsonAtomic } from "./store.js";

const execFileAsync = promisify(execFile);

export type DocFileKind = "pdf" | "office" | "image" | "code" | "text";

export interface IngestedDoc {
  id: string;
  num: number;
  title: string;
  fileName: string;
  sourcePath: string;
  ext: string;
  kind: DocFileKind;
  sizeBytes: number;
  charCount: number;
  summary: string;
  keyPoints: string[];
  tags: string[];
  excerpt: string;
  markdownPath: string;
  obsidianPath?: string;
  createdAt: string;
}

interface DocInboxDb {
  version: number;
  nextNum: number;
  items: IngestedDoc[];
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const OFFICE_EXTS = new Set([".docx", ".doc", ".rtf", ".odt", ".html", ".htm", ".pptx", ".xlsx"]);
const CODE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java",
  ".kt", ".swift", ".c", ".cpp", ".h", ".sql", ".sh", ".zsh", ".css", ".scss", ".json", ".yaml", ".yml", ".toml", ".xml",
]);
const TEXT_EXTS = new Set([".md", ".markdown", ".txt", ".csv", ".tsv", ".log", ".ini"]);

const DENY_PATTERNS = [".env", ".env.*", "*.pem", "*.key", "*.p12", "id_rsa*", "id_ed25519*", ".ssh/", ".aws/", ".gnupg/", ".npmrc", ".netrc"];

function classifyExt(ext: string): DocFileKind | undefined {
  const e = ext.toLowerCase();
  if (e === ".pdf") return "pdf";
  if (OFFICE_EXTS.has(e)) return "office";
  if (IMAGE_EXTS.has(e)) return "image";
  if (CODE_EXTS.has(e)) return "code";
  if (TEXT_EXTS.has(e)) return "text";
  return undefined;
}

function safeSlug(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}\-_ ]+/gu, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 48) || "doc";
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

const PYTHON_OFFICE_EXTRACTOR = `
import sys, zipfile, re
import xml.etree.ElementTree as ET

path = sys.argv[1]
mode = sys.argv[2]

def text_of(xml_bytes):
    root = ET.fromstring(xml_bytes)
    parts = [t.strip() for t in root.itertext() if t and t.strip()]
    return " ".join(parts)

if mode == "pdf":
    import fitz
    doc = fitz.open(path)
    out = []
    for i, page in enumerate(doc):
        if i >= 60:
            break
        txt = page.get_text("text").strip()
        if txt:
            out.append(f"## Page {i + 1}\\n{txt}")
    print("\\n\\n".join(out))
elif mode == "pptx":
    with zipfile.ZipFile(path, "r") as z:
        slides = sorted(
            [n for n in z.namelist() if re.match(r"^ppt/slides/slide\\d+\\.xml$", n)],
            key=lambda s: int(re.search(r"(\\d+)", s).group(1)),
        )
        out = []
        for idx, name in enumerate(slides, 1):
            t = text_of(z.read(name))
            if t:
                out.append(f"## Slide {idx}\\n{t}")
        print("\\n\\n".join(out))
elif mode == "docx":
    with zipfile.ZipFile(path, "r") as z:
        if "word/document.xml" in z.namelist():
            print(text_of(z.read("word/document.xml")))
elif mode == "xlsx":
    with zipfile.ZipFile(path, "r") as z:
        shared = []
        if "xl/sharedStrings.xml" in z.namelist():
            root = ET.fromstring(z.read("xl/sharedStrings.xml"))
            ns = ""
            if root.tag.startswith("{"):
                ns = root.tag.split("}")[0] + "}"
            for si in root.findall(f"{ns}si"):
                shared.append("".join(si.itertext()).strip())
        sheets = sorted([n for n in z.namelist() if re.match(r"^xl/worksheets/sheet\\d+\\.xml$", n)])
        out = []
        for idx, name in enumerate(sheets[:10], 1):
            root = ET.fromstring(z.read(name))
            rows = []
            for row in root.iter():
                if row.tag.endswith("}row") or row.tag == "row":
                    vals = []
                    for c in row:
                        ctype = c.attrib.get("t", "")
                        v_el = next((ch for ch in c if ch.tag.endswith("}v") or ch.tag == "v"), None)
                        if v_el is not None and v_el.text:
                            if ctype == "s" and v_el.text.isdigit() and int(v_el.text) < len(shared):
                                vals.append(shared[int(v_el.text)])
                            else:
                                vals.append(v_el.text)
                    if vals:
                        rows.append(" | ".join(vals[:12]))
            if rows:
                out.append(f"## Sheet {idx}\\n" + "\\n".join(rows[:120]))
        print("\\n\\n".join(out))
`;

async function extractTextLocally(filePath: string, ext: string, brain?: HybridBrain): Promise<string> {
  const e = ext.toLowerCase();
  if (IMAGE_EXTS.has(e)) {
    if (!brain) throw new Error("이미지 분석에는 로컬 브레인이 필요합니다.");
    const b64 = fs.readFileSync(filePath).toString("base64");
    const r = await brain.analyzeImage(
      b64,
      "이 이미지 안의 텍스트(OCR)와 핵심 도표·화면을 한국어 마크다운으로 간결하게 정리해 줘.",
    );
    return r.text;
  }

  if (e === ".pdf") {
    try {
      const { stdout } = await execFileAsync("pdftotext", ["-layout", filePath, "-"], {
        timeout: 20_000,
        maxBuffer: 12 * 1024 * 1024,
      });
      if (stdout.trim()) return stdout.trim();
    } catch {
      /* fallback to PyMuPDF */
    }
    const { stdout } = await execFileAsync("python3", ["-c", PYTHON_OFFICE_EXTRACTOR, filePath, "pdf"], {
      timeout: 25_000,
      maxBuffer: 12 * 1024 * 1024,
    });
    return stdout.trim();
  }

  if (e === ".pptx" || e === ".xlsx") {
    const mode = e === ".pptx" ? "pptx" : "xlsx";
    const { stdout } = await execFileAsync("python3", ["-c", PYTHON_OFFICE_EXTRACTOR, filePath, mode], {
      timeout: 20_000,
      maxBuffer: 12 * 1024 * 1024,
    });
    return stdout.trim();
  }

  if (e === ".docx" || e === ".doc" || e === ".rtf" || e === ".odt" || e === ".html" || e === ".htm") {
    if (process.platform === "darwin") {
      try {
        const { stdout } = await execFileAsync("textutil", ["-convert", "txt", "-stdout", filePath], {
          timeout: 15_000,
          maxBuffer: 12 * 1024 * 1024,
        });
        if (stdout.trim()) return stdout.trim();
      } catch {
        /* fallback */
      }
    }
    if (e === ".docx") {
      const { stdout } = await execFileAsync("python3", ["-c", PYTHON_OFFICE_EXTRACTOR, filePath, "docx"], {
        timeout: 15_000,
        maxBuffer: 12 * 1024 * 1024,
      });
      return stdout.trim();
    }
    const raw = fs.readFileSync(filePath, "utf8");
    return e === ".html" || e === ".htm" ? stripHtml(raw) : raw;
  }

  return fs.readFileSync(filePath, "utf8");
}

function fallbackSummarize(title: string, text: string): { summary: string; keyPoints: string[]; tags: string[] } {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^[#*\-\s]+/, "").trim())
    .filter((l) => l.length >= 8);
  const keyPoints = lines.slice(0, 4).map((l) => l.slice(0, 140));
  const summary = keyPoints.length
    ? `${title} — ${keyPoints.slice(0, 2).join(" / ")}`.slice(0, 280)
    : `${title} 문서 (${text.length}자 추출 완료)`;
  const words = text
    .toLowerCase()
    .match(/[a-z][a-z0-9\-]{2,18}|[가-힣]{2,10}/g) ?? [];
  const freq = new Map<string, number>();
  for (const w of words.slice(0, 800)) {
    if (["the", "and", "for", "with", "that", "this", "from", "있는", "하는", "입니다", "있습니다"].includes(w)) continue;
    freq.set(w, (freq.get(w) ?? 0) + 1);
  }
  const tags = [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([k]) => k);
  return { summary, keyPoints, tags };
}

/**
 * PDF · PPTX · DOCX · XLSX · 코드 · 이미지 드래그&드롭 로컬 문서 인박스.
 * MarkItDown 철학을 macOS 내장 도구(pdftotext · textutil · python3)로 제로-설정 구현해
 * 추출 → 요약 → Obsidian & SQLite 통합 뇌 DB 적재까지 원스톱 처리한다.
 */
export class DocInbox {
  private readonly dbFile: string;
  readonly docsDir: string;
  private db: DocInboxDb;

  constructor(
    dataDir: string,
    private readonly brain?: HybridBrain,
    private readonly obsidianVault?: () => string | undefined,
    private readonly onRecordInsight?: (doc: IngestedDoc, content: string) => void,
  ) {
    this.dbFile = path.join(dataDir, "doc-inbox.json");
    this.docsDir = path.join(dataDir, "docs");
    fs.mkdirSync(this.docsDir, { recursive: true });
    const raw = readJson<Partial<DocInboxDb> | null>(this.dbFile, null);
    this.db = {
      version: 1,
      nextNum: typeof raw?.nextNum === "number" ? raw.nextNum : 1,
      items: Array.isArray(raw?.items) ? raw.items : [],
    };
  }

  private save() {
    writeJsonAtomic(this.dbFile, this.db);
  }

  list(filter?: { query?: string; kind?: string; limit?: number }): IngestedDoc[] {
    let out = [...this.db.items];
    if (filter?.kind && filter.kind !== "전체") {
      out = out.filter((d) => d.kind === filter.kind);
    }
    const q = (filter?.query ?? "").trim().toLowerCase();
    if (q) {
      out = out.filter((d) =>
        `${d.title} ${d.fileName} ${d.summary} ${d.keyPoints.join(" ")} ${d.tags.join(" ")} ${d.excerpt}`.toLowerCase().includes(q),
      );
    }
    return out.slice(0, filter?.limit ?? 80);
  }

  get(id: string): IngestedDoc | undefined {
    return this.db.items.find((d) => d.id === id);
  }

  readFullMarkdown(id: string): string {
    const doc = this.get(id);
    if (!doc) throw new Error("문서를 찾을 수 없습니다.");
    if (fs.existsSync(doc.markdownPath)) return fs.readFileSync(doc.markdownPath, "utf8");
    return `# ${doc.title}\n\n${doc.summary}\n\n${doc.excerpt}`;
  }

  remove(id: string): boolean {
    const idx = this.db.items.findIndex((d) => d.id === id);
    if (idx < 0) return false;
    const [removed] = this.db.items.splice(idx, 1);
    try {
      if (removed.markdownPath && fs.existsSync(removed.markdownPath)) fs.unlinkSync(removed.markdownPath);
    } catch { /* ignore */ }
    this.save();
    return true;
  }

  async ingestFile(filePath: string, opts?: { memo?: string; useAi?: boolean }): Promise<IngestedDoc> {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) throw new Error(`파일을 찾을 수 없습니다: ${resolved}`);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) throw new Error("폴더가 아닌 파일을 선택하세요.");
    if (matchesDenyPath(resolved, DENY_PATTERNS)) {
      throw new Error("보안상 민감 파일(.env, 키, 인증서 등)은 문서 인박스에 적재할 수 없습니다.");
    }

    const fileName = path.basename(resolved);
    const ext = path.extname(fileName).toLowerCase() || ".txt";
    const kind = classifyExt(ext);
    if (!kind) {
      throw new Error(`지원하지 않는 파일 형식입니다 (${ext}). PDF · PPTX · DOCX · XLSX · MD · TXT · 코드 · 이미지를 지원합니다.`);
    }
    const maxBytes = kind === "image" ? 12 * 1024 * 1024 : 40 * 1024 * 1024;
    if (stat.size > maxBytes) {
      throw new Error(`파일이 너무 큽니다 (${(stat.size / 1024 / 1024).toFixed(1)}MB).`);
    }

    const extracted = (await extractTextLocally(resolved, ext, this.brain)).replace(/\u0000/g, "").trim();
    if (!extracted) {
      throw new Error(`문서에서 텍스트를 추출하지 못했습니다: ${fileName}`);
    }

    const title = path.basename(fileName, ext);
    let parsed = fallbackSummarize(title, extracted);

    if (opts?.useAi !== false && this.brain) {
      try {
        const prompt =
          `다음 문서를 분석해 JSON으로만 답하세요. 키: summary(한국어 2문장 핵심 요약), keyPoints(핵심 포인트 최대 5개 배열), tags(영문/한글 키워드 최대 5개 배열).\n` +
          `파일명: ${fileName}${opts?.memo ? `\n사용자 메모: ${opts.memo}` : ""}\n\n` +
          `본문 발췌:\n${extracted.slice(0, 6000)}`;
        const r = await this.brain.chat(
          [
            { role: "system", content: "정확한 JSON 객체만 출력하는 문서 요약 비서입니다. 코드펜스 없이 JSON만 반환하세요." },
            { role: "user", content: prompt },
          ],
          { forceLocal: true, timeoutMs: 35_000, maxTokens: 240 },
        );
        const match = r.text.match(/\{[\s\S]*\}/);
        if (match) {
          const obj = JSON.parse(match[0]) as Partial<{ summary: string; keyPoints: string[]; tags: string[] }>;
          if (typeof obj.summary === "string" && obj.summary.trim()) {
            parsed = {
              summary: obj.summary.trim().slice(0, 420),
              keyPoints: Array.isArray(obj.keyPoints)
                ? obj.keyPoints.map((x) => String(x).trim()).filter(Boolean).slice(0, 5)
                : parsed.keyPoints,
              tags: Array.isArray(obj.tags)
                ? obj.tags.map((x) => String(x).trim()).filter(Boolean).slice(0, 6)
                : parsed.tags,
            };
          }
        }
      } catch {
        /* fallback 유지 */
      }
    }

    const num = this.db.nextNum++;
    const id = `doc-${randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    const mdName = `${String(num).padStart(3, "0")}-${safeSlug(title)}.md`;
    const markdownPath = path.join(this.docsDir, mdName);
    const mdContent = [
      `---`,
      `id: ${id}`,
      `title: "${title.replace(/"/g, "'")}"`,
      `source: "${resolved.replace(/"/g, "'")}"`,
      `kind: ${kind}`,
      `tags: [${parsed.tags.join(", ")}]`,
      `created: ${createdAt}`,
      `---`,
      ``,
      `# ${title}`,
      ``,
      `> **요약**: ${parsed.summary}`,
      opts?.memo ? `> **메모**: ${opts.memo}` : "",
      ``,
      parsed.keyPoints.length ? `## 핵심 포인트\n${parsed.keyPoints.map((p) => `- ${p}`).join("\n")}\n` : "",
      `## 추출 본문 (${extracted.length.toLocaleString()}자)`,
      ``,
      extracted.slice(0, 120_000),
      ``,
    ].filter((l) => l !== undefined).join("\n");

    fs.writeFileSync(markdownPath, mdContent, "utf8");

    let obsidianPath: string | undefined;
    const vault = this.obsidianVault?.();
    if (vault && fs.existsSync(vault)) {
      try {
        const obsDir = path.join(vault, "ACP-Hub", "Docs");
        fs.mkdirSync(obsDir, { recursive: true });
        obsidianPath = path.join(obsDir, mdName);
        fs.writeFileSync(obsidianPath, mdContent, "utf8");
      } catch {
        obsidianPath = undefined;
      }
    }

    const doc: IngestedDoc = {
      id,
      num,
      title,
      fileName,
      sourcePath: resolved,
      ext,
      kind,
      sizeBytes: stat.size,
      charCount: extracted.length,
      summary: parsed.summary,
      keyPoints: parsed.keyPoints,
      tags: parsed.tags,
      excerpt: extracted.slice(0, 1200),
      markdownPath,
      obsidianPath,
      createdAt,
    };

    this.db.items.unshift(doc);
    if (this.db.items.length > 300) this.db.items.length = 300;
    this.save();
    this.onRecordInsight?.(doc, extracted.slice(0, 8000));
    return doc;
  }

  async ask(id: string, question: string): Promise<{ answer: string; provider: string; model: string }> {
    const doc = this.get(id);
    if (!doc) throw new Error("문서를 찾을 수 없습니다.");
    if (!this.brain) throw new Error("로컬 브레인이 설정되지 않았습니다.");
    const full = this.readFullMarkdown(id).slice(0, 12_000);
    const res = await this.brain.chat(
      [
        { role: "system", content: "제공된 문서 내용에만 근거해 한국어로 정확하고 간결하게 답변하는 개인 비서입니다." },
        { role: "user", content: `[문서: ${doc.fileName}]\n${full}\n\n[질문]\n${question}` },
      ],
      { forceLocal: true, timeoutMs: 40_000, maxTokens: 380 },
    );
    return { answer: res.text, provider: res.provider, model: res.model };
  }
}
