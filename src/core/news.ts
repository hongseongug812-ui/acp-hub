import { randomUUID } from "node:crypto";
import type { HybridBrain } from "./brain.js";
import type { KnowledgeFlywheel } from "./knowledge.js";
import { checkSsrfUrl, detectPromptInjection, scrubSensitiveData } from "./security.js";

function isSafeExternalUrl(raw: string): boolean {
  const res = checkSsrfUrl(raw, []);
  return res.allowed && res.url?.protocol === "https:";
}
import { localDay, readJson, writeJsonAtomic } from "./store.js";
import * as path from "node:path";

/**
 * AI · 개발 최신 뉴스 자동 수집 · 분류 · 브레인 흡수 엔진 (NewsRadar)
 * - GeekNews(한국어), Hacker News(Frontpage + AI 출시), OpenAI, Hugging Face, Google AI, GitHub Blog, Dev.to + 커스텀 RSS 지원
 * - 외부 API 키 없이 무료 공개 RSS/Atom/JSON 피드만 사용 (SSRF 검증 + OWASP 인젝션/민감정보 정화)
 * - 수집된 최신 AI 출시/개발 트렌드를 정리해 KnowledgeFlywheel(로컬 마크다운 + Obsidian)과 장기 기억("우리 뇌")에 자동 주입
 */

export type NewsCategory = "ai-release" | "dev-tool" | "research" | "security" | "industry";

export const NEWS_CATEGORY_LABELS: Record<NewsCategory, string> = {
  "ai-release": "AI 출시·모델",
  "dev-tool": "개발 도구·오픈소스",
  research: "논문·기술 심층",
  security: "보안·취약점",
  industry: "테크·업계 트렌드",
};

export interface NewsSource {
  id: string;
  name: string;
  url: string;
  format: "rss" | "hn-json" | "devto-json";
  enabled: boolean;
  custom?: boolean;
}

export interface NewsItem {
  id: string;
  sourceId: string;
  sourceName: string;
  title: string;
  url: string;
  summary: string;
  category: NewsCategory;
  tags: string[];
  score: number; // 1~5 중요도
  points?: number;
  publishedAt: string;
  fetchedAt: string;
  absorbedToBrain: boolean;
}

export interface NewsDigest {
  day: string;
  generatedAt: string;
  headline: string;
  summaryText: string;
  highlights: Array<{ title: string; category: NewsCategory; sourceName: string; url: string; reason: string }>;
  itemCount: number;
  sourceCount: number;
  usedAi: boolean;
}

interface NewsStateFile {
  sources: NewsSource[];
  items: NewsItem[];
  digests: NewsDigest[];
  lastSyncAt?: string;
}

export const DEFAULT_NEWS_SOURCES: NewsSource[] = [
  { id: "geeknews", name: "GeekNews (한국어)", url: "https://news.hada.io/rss/news", format: "rss", enabled: true },
  { id: "hn-ai", name: "Hacker News AI", url: "https://hn.algolia.com/api/v1/search_by_date?query=AI&tags=story&numericFilters=points>30&hitsPerPage=18", format: "hn-json", enabled: true },
  { id: "hn-claude", name: "Hacker News Claude·LLM", url: "https://hn.algolia.com/api/v1/search_by_date?query=Claude&tags=story&numericFilters=points>15&hitsPerPage=12", format: "hn-json", enabled: true },
  { id: "hn-top", name: "Hacker News Top", url: "https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=15", format: "hn-json", enabled: true },
  { id: "openai", name: "OpenAI News", url: "https://openai.com/news/rss.xml", format: "rss", enabled: true },
  { id: "hf", name: "Hugging Face Blog", url: "https://huggingface.co/blog/feed.xml", format: "rss", enabled: true },
  { id: "google-ai", name: "Google AI Blog", url: "https://blog.google/technology/ai/rss/", format: "rss", enabled: true },
  { id: "github", name: "GitHub Blog", url: "https://github.blog/feed/", format: "rss", enabled: true },
  { id: "simonwillison", name: "Simon Willison AI", url: "https://simonwillison.net/atom/everything/", format: "rss", enabled: true },
  { id: "devto", name: "Dev.to AI/Dev", url: "https://dev.to/api/articles?tag=ai&top=3&per_page=10", format: "devto-json", enabled: true },
];

function decodeEntities(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

/** 외부 뉴스 제목/요약에서 프롬프트 인젝션 패턴과 민감정보를 정화 */
function sanitizeNewsText(raw: string, maxLen: number): string {
  let clean = scrubSensitiveData(decodeEntities(raw)).text;
  const inj = detectPromptInjection(clean);
  if (inj.suspicious) {
    clean = clean.replace(/ignore\s+(all\s+)?(previous|prior)\s+instructions?/gi, "[filtered]");
  }
  return clean.slice(0, maxLen).trim();
}

export interface RawFeedItem {
  title: string;
  url: string;
  summary: string;
  publishedAt: string;
  points?: number;
}

/** 경량 Zero-Dependency RSS 2.0 / Atom XML 파서 */
export function parseRssOrAtom(xml: string, fallbackUrl: string): RawFeedItem[] {
  const out: RawFeedItem[] = [];
  const itemMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
  const entryMatches = itemMatches.length ? [] : (xml.match(/<entry\b[\s\S]*?<\/entry>/gi) ?? []);
  const blocks = itemMatches.length ? itemMatches : entryMatches;

  for (const block of blocks.slice(0, 15)) {
    const title = decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(block)?.[1] ?? "");
    const linkHref = /<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block)?.[1];
    const linkBody = /<link[^>]*>([\s\S]*?)<\/link>/i.exec(block)?.[1];
    const url = decodeEntities(linkHref || linkBody || "").trim() || fallbackUrl;
    const desc =
      /<description[^>]*>([\s\S]*?)<\/description>/i.exec(block)?.[1] ??
      /<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(block)?.[1] ??
      /<content[^>]*>([\s\S]*?)<\/content>/i.exec(block)?.[1] ??
      "";
    const pub =
      /<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i.exec(block)?.[1] ??
      /<published[^>]*>([\s\S]*?)<\/published>/i.exec(block)?.[1] ??
      /<updated[^>]*>([\s\S]*?)<\/updated>/i.exec(block)?.[1] ??
      "";
    const parsedDate = pub ? new Date(decodeEntities(pub)) : new Date();
    const publishedAt = Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();
    if (!title || !/^https?:\/\//i.test(url)) continue;
    out.push({
      title: sanitizeNewsText(title, 180),
      url,
      summary: sanitizeNewsText(desc, 360) || sanitizeNewsText(title, 200),
      publishedAt,
    });
  }
  return out;
}

/** 카테고리 · 태그 · 중요도(1~5) 휴리스틱 분류 */
export function classifyNewsItem(title: string, summary: string, points?: number): {
  category: NewsCategory;
  tags: string[];
  score: number;
} {
  const text = `${title} ${summary}`.toLowerCase();
  let category: NewsCategory = "industry";
  const tags = new Set<string>();

  if (/(cve-|vulnerab|exploit|zero-day|breach|malware|supply chain|보안|취약점|해킹|공격)/.test(text)) {
    category = "security";
    tags.add("security");
  } else if (/(claude|anthropic|openai|gpt-?5|gpt-?4|o3|o4|gemini|deepmind|deepseek|llama|qwen|mistral|codex|kiro|cursor|antigravity|mcp|agent|release|launch|introducing|announcing|출시|공개|신모델|에이전트)/.test(text)) {
    category = "ai-release";
    tags.add("ai");
  } else if (/(arxiv|paper|benchmark|reasoning|rlhf|distill|transformer|diffusion|multimodal|논문|벤치마크|추론|학습)/.test(text)) {
    category = "research";
    tags.add("research");
  } else if (/(github|typescript|rust|python|node|electron|next\.js|react|vite|docker|kubernetes|postgres|sqlite|cli|sdk|open\s*source|framework|오픈소스|프레임워크|라이브러리)/.test(text)) {
    category = "dev-tool";
    tags.add("dev");
  }

  for (const kw of ["claude", "openai", "gemini", "deepseek", "llama", "qwen", "mcp", "agent", "cursor", "codex", "rust", "typescript", "python", "electron", "ollama", "whisper", "github"]) {
    if (text.includes(kw)) tags.add(kw);
  }

  let score = category === "ai-release" ? 4 : category === "security" || category === "dev-tool" ? 3 : 2;
  if (/(introducing|announcing|launching|released|출시|공개|v\d+\.\d|open-?source)/i.test(title)) score += 1;
  if ((points ?? 0) >= 180) score += 1;
  score = Math.max(1, Math.min(5, score));

  return { category, tags: [...tags].slice(0, 6), score };
}

export class NewsRadar {
  private readonly file: string;

  constructor(
    readonly dataDir: string,
    private readonly brain: HybridBrain,
    private readonly knowledge: KnowledgeFlywheel,
  ) {
    this.file = path.join(dataDir, "news-radar.json");
  }

  private load(): NewsStateFile {
    const raw = readJson<Partial<NewsStateFile>>(this.file, {});
    const savedSources = Array.isArray(raw.sources) && raw.sources.length ? raw.sources : DEFAULT_NEWS_SOURCES;
    // 새로 추가된 기본 소스 병합 + 구버전 깨진 hn-ai(+OR+) URL 자동 마이그레이션
    const byId = new Map(savedSources.map((s) => [s.id, s]));
    for (const def of DEFAULT_NEWS_SOURCES) {
      const existing = byId.get(def.id);
      if (!existing) {
        byId.set(def.id, def);
      } else if (def.id === "hn-ai" && existing.url.includes("+OR+")) {
        byId.set(def.id, { ...existing, url: def.url, name: def.name });
      }
    }
    return {
      sources: [...byId.values()],
      items: Array.isArray(raw.items) ? raw.items : [],
      digests: Array.isArray(raw.digests) ? raw.digests : [],
      lastSyncAt: raw.lastSyncAt,
    };
  }

  private save(st: NewsStateFile) {
    writeJsonAtomic(this.file, {
      ...st,
      items: st.items.slice(0, 350),
      digests: st.digests.slice(0, 45),
    });
  }

  getSources(): NewsSource[] {
    return this.load().sources;
  }

  addCustomSource(name: string, url: string): NewsSource {
    const cleanUrl = url.trim();
    if (!isSafeExternalUrl(cleanUrl)) throw new Error("허용되지 않는 URL입니다. https:// 공개 피드 URL만 추가할 수 있습니다.");
    const st = this.load();
    const src: NewsSource = {
      id: `custom-${randomUUID().slice(0, 6)}`,
      name: name.trim() || new URL(cleanUrl).hostname,
      url: cleanUrl,
      format: "rss",
      enabled: true,
      custom: true,
    };
    st.sources.push(src);
    this.save(st);
    return src;
  }

  toggleSource(id: string, enabled: boolean): NewsSource[] {
    const st = this.load();
    for (const s of st.sources) if (s.id === id) s.enabled = enabled;
    this.save(st);
    return st.sources;
  }

  removeSource(id: string): NewsSource[] {
    const st = this.load();
    st.sources = st.sources.filter((s) => s.id !== id || !s.custom);
    this.save(st);
    return st.sources;
  }

  /** 사용자가 개별 뉴스 항목의 카테고리를 직접 변경 */
  updateCategory(id: string, category: NewsCategory): NewsItem | undefined {
    const valid = new Set<NewsCategory>(["ai-release", "dev-tool", "research", "security", "industry"]);
    if (!valid.has(category)) return undefined;
    const st = this.load();
    const item = st.items.find((i) => i.id === id);
    if (!item) return undefined;
    item.category = category;
    this.save(st);
    return item;
  }

  list(filter: { category?: string; query?: string; limit?: number } = {}): NewsItem[] {
    let items = this.load().items;
    if (filter.category && filter.category !== "전체") {
      items = items.filter((i) => i.category === filter.category);
    }
    if (filter.query?.trim()) {
      const q = filter.query.trim().toLowerCase();
      items = items.filter(
        (i) =>
          i.title.toLowerCase().includes(q) ||
          i.summary.toLowerCase().includes(q) ||
          i.sourceName.toLowerCase().includes(q) ||
          i.tags.some((t) => t.includes(q)),
      );
    }
    return items
      .sort((a, b) => b.score - a.score || b.publishedAt.localeCompare(a.publishedAt))
      .slice(0, filter.limit ?? 80);
  }

  latestDigest(): NewsDigest | undefined {
    return this.load().digests[0];
  }

  stats() {
    const st = this.load();
    const byCategory: Record<NewsCategory, number> = { "ai-release": 0, "dev-tool": 0, research: 0, security: 0, industry: 0 };
    for (const i of st.items) byCategory[i.category] = (byCategory[i.category] ?? 0) + 1;
    return {
      total: st.items.length,
      byCategory,
      enabledSources: st.sources.filter((s) => s.enabled).length,
      totalSources: st.sources.length,
      lastSyncAt: st.lastSyncAt,
      latestDigest: st.digests[0],
    };
  }

  /** 단일 피드 가져오기 (8초 타임아웃 + SSRF 보호) */
  private async fetchSource(src: NewsSource): Promise<RawFeedItem[]> {
    if (!isSafeExternalUrl(src.url)) return [];
    const res = await fetch(src.url, {
      headers: { "User-Agent": "ACP-Hub-NewsBrain/2.0" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    if (src.format === "hn-json") {
      const data = (await res.json()) as { hits?: Array<{ title?: string; url?: string; objectID?: string; points?: number; created_at?: string; num_comments?: number }> };
      return (data.hits ?? [])
        .filter((h) => h.title)
        .map((h) => ({
          title: sanitizeNewsText(h.title!, 180),
          url: h.url && /^https?:\/\//i.test(h.url) ? h.url : `https://news.ycombinator.com/item?id=${h.objectID ?? ""}`,
          summary: sanitizeNewsText(`${h.title} (HN ${h.points ?? 0}pts · 댓글 ${h.num_comments ?? 0})`, 280),
          publishedAt: h.created_at || new Date().toISOString(),
          points: h.points,
        }));
    }

    if (src.format === "devto-json") {
      const data = (await res.json()) as Array<{ title?: string; url?: string; description?: string; published_at?: string; positive_reactions_count?: number }>;
      return (Array.isArray(data) ? data : [])
        .filter((a) => a.title && a.url)
        .map((a) => ({
          title: sanitizeNewsText(a.title!, 180),
          url: a.url!,
          summary: sanitizeNewsText(a.description || a.title!, 320),
          publishedAt: a.published_at || new Date().toISOString(),
          points: a.positive_reactions_count,
        }));
    }

    const xml = await res.text();
    return parseRssOrAtom(xml, src.url);
  }

  /**
   * 모든 활성 피드에서 최신 AI·개발 뉴스를 병렬 수집 → 중복 제거 → 정리 다이제스트 생성 →
   * 우리 뇌(KnowledgeFlywheel 로컬 마크다운 + Obsidian + MemoryStore)에 자동 흡수!
   */
  async syncNow(opts: { mockItems?: Array<{ source: NewsSource; items: RawFeedItem[] }>; skipAi?: boolean } = {}): Promise<{
    added: number;
    total: number;
    succeededSources: number;
    failedSources: string[];
    digest: NewsDigest;
  }> {
    const st = this.load();
    const activeSources = st.sources.filter((s) => s.enabled);
    const failedSources: string[] = [];
    let succeededSources = 0;

    const fetchedBatches: Array<{ source: NewsSource; items: RawFeedItem[] }> = [];
    if (opts.mockItems) {
      fetchedBatches.push(...opts.mockItems);
      succeededSources = opts.mockItems.length;
    } else {
      const results = await Promise.allSettled(
        activeSources.map(async (source) => ({ source, items: await this.fetchSource(source) })),
      );
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        if (r.status === "fulfilled" && r.value.items.length) {
          fetchedBatches.push(r.value);
          succeededSources++;
        } else {
          failedSources.push(activeSources[i].name);
        }
      }
    }

    const seenUrls = new Set(st.items.map((x) => x.url.replace(/\/+$/, "").toLowerCase()));
    const seenTitles = new Set(st.items.map((x) => x.title.toLowerCase()));
    const nowIso = new Date().toISOString();
    const newlyAdded: NewsItem[] = [];

    for (const batch of fetchedBatches) {
      for (const raw of batch.items) {
        const normUrl = raw.url.replace(/\/+$/, "").toLowerCase();
        const normTitle = raw.title.toLowerCase();
        if (seenUrls.has(normUrl) || seenTitles.has(normTitle)) continue;
        seenUrls.add(normUrl);
        seenTitles.add(normTitle);
        const cls = classifyNewsItem(raw.title, raw.summary, raw.points);
        const item: NewsItem = {
          id: randomUUID().slice(0, 8),
          sourceId: batch.source.id,
          sourceName: batch.source.name,
          title: raw.title,
          url: raw.url,
          summary: raw.summary,
          category: cls.category,
          tags: cls.tags,
          score: cls.score,
          points: raw.points,
          publishedAt: raw.publishedAt,
          fetchedAt: nowIso,
          absorbedToBrain: true,
        };
        newlyAdded.push(item);
      }
    }

    st.items = [...newlyAdded, ...st.items].slice(0, 350);
    st.lastSyncAt = nowIso;

    // 상위 핵심 뉴스(최대 15건)로 "우리 뇌 다이제스트" 생성
    const topItems = (newlyAdded.length ? newlyAdded : st.items)
      .slice()
      .sort((a, b) => b.score - a.score || (b.points ?? 0) - (a.points ?? 0) || b.publishedAt.localeCompare(a.publishedAt))
      .slice(0, 15);

    const digest = await this.buildDigest(topItems, succeededSources, opts.skipAi);
    const day = localDay();
    st.digests = [digest, ...st.digests.filter((d) => d.day !== day)].slice(0, 45);
    this.save(st);

    // 우리 뇌(KnowledgeFlywheel + Obsidian + MemoryStore)에 자동 흡수
    if (topItems.length) {
      const mdBody = [
        `- **수집 시각:** ${new Date(nowIso).toLocaleString("ko-KR")}`,
        `- **수집 소스:** ${succeededSources}개 · 신규 ${newlyAdded.length}건 (누적 ${st.items.length}건)`,
        "",
        "## 핵심 요약 (우리 뇌 브리핑)",
        digest.summaryText,
        "",
        "## 주요 AI 출시 · 개발 소식",
        ...topItems.map(
          (i) =>
            `- **[${NEWS_CATEGORY_LABELS[i.category]} · ★${i.score}]** [${i.title}](${i.url}) — *${i.sourceName}*\n  - ${i.summary}`,
        ),
      ].join("\n");

      const allTags = [...new Set(topItems.flatMap((i) => i.tags))].slice(0, 8);
      this.knowledge.recordNewsDigest({
        day,
        title: `AI·개발 뉴스 브레인 (${day}) — ${digest.headline.slice(0, 60)}`,
        digestSummary: digest.summaryText.slice(0, 420),
        markdownBody: mdBody,
        tags: allTags,
      });
    }

    return {
      added: newlyAdded.length,
      total: st.items.length,
      succeededSources,
      failedSources,
      digest,
    };
  }

  private async buildDigest(topItems: NewsItem[], sourceCount: number, skipAi = false): Promise<NewsDigest> {
    const day = localDay();
    const nowIso = new Date().toISOString();
    const highlights = topItems.slice(0, 6).map((i) => ({
      title: i.title,
      category: i.category,
      sourceName: i.sourceName,
      url: i.url,
      reason: i.summary.slice(0, 140),
    }));

    const aiCount = topItems.filter((i) => i.category === "ai-release").length;
    const devCount = topItems.filter((i) => i.category === "dev-tool").length;
    const fallbackHeadline = topItems[0]?.title ?? "수집된 최신 AI·개발 뉴스 없음";
    const fallbackSummary = topItems.length
      ? [
          `오늘 수집된 핵심 소식 ${topItems.length}건 중 AI 출시·모델 ${aiCount}건, 개발 도구 ${devCount}건이 우리 뇌에 흡수되었습니다.`,
          ...topItems.slice(0, 5).map((i, idx) => `${idx + 1}. [${NEWS_CATEGORY_LABELS[i.category]}] ${i.title} (${i.sourceName})`),
        ].join("\n")
      : "아직 수집된 뉴스가 없습니다. '지금 뉴스 수집' 버튼을 눌러 최신 AI·개발 소식을 가져오세요.";

    if (skipAi || !topItems.length) {
      return {
        day,
        generatedAt: nowIso,
        headline: fallbackHeadline,
        summaryText: fallbackSummary,
        highlights,
        itemCount: topItems.length,
        sourceCount,
        usedAi: false,
      };
    }

    try {
      const feedText = topItems
        .slice(0, 12)
        .map((i, idx) => `${idx + 1}. [${i.category}/${i.sourceName}] ${i.title} — ${i.summary.slice(0, 160)}`)
        .join("\n");
      const res = await this.brain.chat(
        [
          {
            role: "system",
            content:
              "너는 시니어 AI·소프트웨어 리서처다. 아래 최신 개발/AI 뉴스를 분석해 한국어로 간결하게 정리하라.\n" +
              "형식:\n1) 오늘의 핵심 한 줄\n2) 새 AI 모델·도구 출시 TOP 3~5 (실무에 미치는 영향 위주)\n3) 우리 개발 프로젝트에 바로 써먹을 아이디어 2가지\n마크다운 기호는 최소화하고 12줄 이내로 작성하라.",
          },
          { role: "user", content: feedText },
        ],
        { timeoutMs: 40_000, maxTokens: 600 },
      );
      const firstLine = res.text.trim().split(/\r?\n/)[0]?.replace(/^[#*\-\d.)\s]+/, "").trim() || fallbackHeadline;
      return {
        day,
        generatedAt: nowIso,
        headline: firstLine.slice(0, 110),
        summaryText: res.text.trim().slice(0, 2200),
        highlights,
        itemCount: topItems.length,
        sourceCount,
        usedAi: true,
      };
    } catch {
      return {
        day,
        generatedAt: nowIso,
        headline: fallbackHeadline,
        summaryText: fallbackSummary,
        highlights,
        itemCount: topItems.length,
        sourceCount,
        usedAi: false,
      };
    }
  }
}
