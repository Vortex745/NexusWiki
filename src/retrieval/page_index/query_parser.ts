import { getBareLeadingSectionRef } from "../section_intent"

const CN_DIGITS: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}

const ARABIC_TO_CN: Record<number, string> = {
  1: "一",
  2: "二",
  3: "三",
  4: "四",
  5: "五",
  6: "六",
  7: "七",
  8: "八",
  9: "九",
  10: "十",
}

const TOC_RE =
  /(?:目录|大纲|章节结构|有哪些章节|有哪些部分|整体结构|table\s+of\s+contents|\btoc\b|\boutline\b)/i
const TOC_STRIP_RE =
  /(?:这份|这个|该)?(?:文档|文件|手册|报告)?的?(?:目录|大纲|章节结构|整体结构|结构)|有哪些章节|有哪些部分|table\s+of\s+contents|\btoc\b|\boutline\b/gi
const PAGE_RANGE_CN_RE =
  /第\s*([0-9一二两三四五六七八九十百]+)\s*(?:[-~到至]\s*第?\s*([0-9一二两三四五六七八九十百]+))?\s*页/g
const PAGE_RANGE_EN_RE =
  /\b(?:pages?|pp?\.?)\s*(\d+)(?:\s*[-–~to]+\s*(\d+))?\b/gi
const CHAPTER_CN_RE = /第\s*([0-9一二两三四五六七八九十百]+)\s*(章|节|部分|篇|条)/g
const CHAPTER_EN_RE = /\b(chapter|section|part|appendix)\s+([0-9]+(?:\.[0-9]+)*|[ivxlcdm]+)\b/gi
const CN_FILLER_RE =
  /(?:请帮我|帮我|请问|请看|查看|看看|列出|列一下|展示|告诉我|讲了什么|说了什么|写了什么|是什么|有哪些|的内容|内容|介绍|说明|一下|关于|里面|当中|中|里|的|了|吗|呢|啊|吧|和|与|及)/g
const EN_FILLER_RE =
  /\b(?:what|does|show|me|the|is|are|on|in|of|for|about|tell|list|give|summary|details|overview|please|can|you|document|file)\b/gi

const MAX_EXPLICIT_PAGE_SPAN = 30

export type ParsedQueryTier = "tier1_pages" | "tier1_toc" | "tier1_chapter" | "tier2_llm"

export interface ParsedPageIndexQuery {
  raw: string
  pages: number[]
  isTocOverview: boolean
  chapterRefs: string[]
  chapterSearchVariants: string[]
  contentTokens: string[]
  substantiveChars: number
  tier: ParsedQueryTier
}

export function parseChineseOrArabicNumber(raw: string): number | null {
  const trimmed = raw.trim()
  if (/^\d+$/.test(trimmed)) {
    const num = Number.parseInt(trimmed, 10)
    return Number.isFinite(num) && num >= 1 ? num : null
  }
  if (trimmed === "十") return 10
  let total = 0
  let current = 0
  for (const ch of trimmed) {
    if (ch === "十") {
      total += (current || 1) * 10
      current = 0
    } else if (ch === "百") {
      total += (current || 1) * 100
      current = 0
    } else if (ch in CN_DIGITS) {
      current = CN_DIGITS[ch]
    } else {
      return null
    }
  }
  const value = total + current
  return value >= 1 ? value : null
}

function buildChapterVariants(num: number | null, unit: string, rawRef: string): string[] {
  const variants = new Set<string>([rawRef])
  if (num !== null) {
    const cn = ARABIC_TO_CN[num]
    if (unit === "章" || unit === "chapter") {
      variants.add(`第${num}章`)
      if (cn) variants.add(`第${cn}章`)
      variants.add(`Chapter ${num}`)
    } else if (unit === "节" || unit === "section") {
      variants.add(`第${num}节`)
      if (cn) variants.add(`第${cn}节`)
      variants.add(`Section ${num}`)
    } else if (unit === "部分" || unit === "part") {
      variants.add(`第${num}部分`)
      if (cn) variants.add(`第${cn}部分`)
      variants.add(`Part ${num}`)
    }
  }
  return [...variants]
}

export function extractSearchTokens(text: string): string[] {
  const tokens: string[] = []
  const cleaned = text
    .replace(/([\u3400-\u9fff\uf900-\ufaff])([a-zA-Z0-9])/g, "$1 $2")
    .replace(/([a-zA-Z0-9])([\u3400-\u9fff\uf900-\ufaff])/g, "$1 $2")
    .replace(CN_FILLER_RE, " ")
    .replace(EN_FILLER_RE, " ")
    .replace(/[\s,，。！？?!:：;；/\\()（）【】[\]《》"'`\-—]+/g, " ")
    .trim()
  if (!cleaned) return []

  for (const part of cleaned.split(/\s+/)) {
    if (!part) continue
    const lower = part.toLowerCase()
    if (/^[\u3400-\u9fff\uf900-\ufaff]+$/.test(part)) {
      if (part.length >= 2) tokens.push(part)
      if (part.length > 4) {
        for (let i = 0; i <= part.length - 2 && tokens.length < 10; i += 2) {
          tokens.push(part.slice(i, i + 2))
        }
      }
    } else if (lower.length >= 2) {
      tokens.push(lower)
    }
  }
  return [...new Set(tokens)].slice(0, 10)
}

export function parsePageIndexQuery(text: string): ParsedPageIndexQuery {
  const pages = new Set<number>()
  let remainder = text

  for (const re of [PAGE_RANGE_CN_RE, PAGE_RANGE_EN_RE]) {
    re.lastIndex = 0
    for (const match of text.matchAll(re)) {
      const start = parseChineseOrArabicNumber(match[1])
      const end = match[2] ? parseChineseOrArabicNumber(match[2]) : start
      if (start && end && start >= 1 && end >= start && end - start <= MAX_EXPLICIT_PAGE_SPAN) {
        for (let p = start; p <= end; p += 1) pages.add(p)
      }
      remainder = remainder.replace(match[0], " ")
    }
  }

  const chapterRefs: string[] = []
  const variantSet = new Set<string>()

  CHAPTER_CN_RE.lastIndex = 0
  for (const match of text.matchAll(CHAPTER_CN_RE)) {
    const compact = match[0].replace(/\s+/g, "")
    chapterRefs.push(compact)
    const num = parseChineseOrArabicNumber(match[1])
    for (const v of buildChapterVariants(num, match[2], compact)) variantSet.add(v)
    remainder = remainder.replace(match[0], " ")
  }

  CHAPTER_EN_RE.lastIndex = 0
  for (const match of text.matchAll(CHAPTER_EN_RE)) {
    const normalized = `${match[1].toLowerCase()} ${match[2].toLowerCase()}`
    chapterRefs.push(normalized)
    const num = /^\d+$/.test(match[2]) ? Number.parseInt(match[2], 10) : null
    for (const v of buildChapterVariants(num, match[1].toLowerCase(), normalized)) {
      variantSet.add(v)
    }
    remainder = remainder.replace(match[0], " ")
  }

  const bareLeadingSectionRef = getBareLeadingSectionRef(text)
  if (bareLeadingSectionRef) {
    const ref = bareLeadingSectionRef
    chapterRefs.push(ref)
    variantSet.add(ref)
    remainder = remainder.replace(ref, " ")
  }

  const isTocOverview = TOC_RE.test(text)
  if (isTocOverview) {
    remainder = remainder.replace(TOC_STRIP_RE, " ")
  }

  const stripped = remainder
    .replace(CN_FILLER_RE, " ")
    .replace(EN_FILLER_RE, " ")
    .replace(/[\s,，。！？?!:：;；/\\()（）【】[\]《》"'`\-—]+/g, " ")
    .trim()
  const substantiveChars = stripped.replace(/\s+/g, "").length
  const contentTokens = extractSearchTokens(stripped)

  let tier: ParsedQueryTier = "tier2_llm"
  if (pages.size > 0) {
    tier = "tier1_pages"
  } else if (isTocOverview && substantiveChars <= 3) {
    tier = "tier1_toc"
  } else if (chapterRefs.length > 0 && substantiveChars <= 3) {
    tier = "tier1_chapter"
  }

  return {
    raw: text,
    pages: [...pages].sort((a, b) => a - b),
    isTocOverview,
    chapterRefs: [...new Set(chapterRefs)],
    chapterSearchVariants: [...variantSet],
    contentTokens,
    substantiveChars,
    tier,
  }
}
