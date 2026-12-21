import { isUtf8 } from "node:buffer"
import { decodeTextBytes } from "./parser/direct_text"

export interface DecodedTextResult {
  text: string
  encoding: string
  source: "bom" | "header" | "meta" | "strict-utf8" | "fallback-gbk"
  hasReplacementChar: boolean
  hasNullByte: boolean
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  middot: "\u00b7",
  bull: "\u2022",
  times: "\u00d7",
  divide: "\u00f7",
}

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
])

const RAW_TEXT_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "textarea",
  "title",
])

const DROP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "iframe",
  "canvas",
  "form",
  "object",
  "embed",
  "title",
  "head",
])

const BOILERPLATE_TAGS = new Set(["nav", "aside"])
const SCOPED_BOILERPLATE_TAGS = new Set(["header", "footer"])
const BOILERPLATE_ROLES = new Set([
  "navigation",
  "banner",
  "contentinfo",
  "complementary",
])
const BOILERPLATE_TOKENS = new Set([
  "nav",
  "navbar",
  "site-header",
  "site-footer",
  "sidebar",
  "sidebar-nav",
  "breadcrumb",
  "breadcrumbs",
  "cookie-banner",
  "ad",
  "ads",
  "advertisement",
])
const PROTECTED_CONTENT_TAGS = new Set(["html", "body", "main", "article"])

const BLOCK_CONTAINER_TAGS = new Set([
  "html",
  "body",
  "main",
  "article",
  "section",
  "div",
  "p",
  "header",
  "footer",
  "figure",
  "figcaption",
  "details",
  "summary",
  "address",
  "dl",
  "dt",
  "dd",
])

const IMPLICIT_CLOSE_SIBLINGS = new Map<string, Set<string>>([
  ["p", new Set(["p"])],
  ["li", new Set(["li"])],
  ["dt", new Set(["dt", "dd"])],
  ["dd", new Set(["dt", "dd"])],
  ["td", new Set(["td", "th"])],
  ["th", new Set(["td", "th"])],
])

const META_SNIFF_BYTES = 8192

export function parseContentTypeCharset(
  contentTypeHeader: string | null | undefined,
): string | undefined {
  if (!contentTypeHeader) return undefined
  const match = /;\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;]+))/i.exec(
    contentTypeHeader,
  )
  const raw = match?.[1] ?? match?.[2] ?? match?.[3]
  const normalized = raw?.trim().toLowerCase()
  return normalized || undefined
}

function normalizeDecodedText(text: string): string {
  const withoutBom = text.startsWith("\uFEFF") ? text.slice(1) : text
  return withoutBom.replace(/\r\n?/g, "\n")
}

function tryDecodeWithLabel(
  bytes: Buffer,
  label: string,
  stream = false,
): { text: string; encoding: string; hadFatalFallback: boolean } | null {
  let fatalDecoder: InstanceType<typeof TextDecoder>
  try {
    fatalDecoder = new TextDecoder(label, { fatal: true, ignoreBOM: true })
  } catch {
    return null
  }
  const encoding = fatalDecoder.encoding
  try {
    return {
      text: fatalDecoder.decode(bytes, { stream }),
      encoding,
      hadFatalFallback: false,
    }
  } catch {
    return {
      text: new TextDecoder(encoding, { fatal: false, ignoreBOM: true }).decode(bytes, { stream }),
      encoding,
      hadFatalFallback: true,
    }
  }
}

function sniffHtmlMetaCharset(bytes: Buffer): string | undefined {
  const head = bytes
    .subarray(0, META_SNIFF_BYTES)
    .toString("latin1")
    .replace(/<!--[\s\S]*?-->/g, "")
  const metaRegex = /<meta\b([^>]*)>/gi
  let match: RegExpExecArray | null
  while ((match = metaRegex.exec(head)) !== null) {
    const attrs = parseAttributes(match[1])
    if (attrs.charset) {
      const candidate = attrs.charset.trim().toLowerCase()
      if (candidate) return candidate
    }
    if (attrs["http-equiv"]?.trim().toLowerCase() === "content-type" && attrs.content) {
      const candidate = parseContentTypeCharset(attrs.content)
      if (candidate) return candidate
    }
  }
  return undefined
}

export function decodeResponseBytes(
  bytes: Buffer,
  contentTypeCharset?: string,
  sniffMetaCharset = true,
  maxBytes?: number,
): DecodedTextResult {
  const decodeBytes = maxBytes === undefined ? bytes : bytes.subarray(0, maxBytes)
  const truncated = decodeBytes.length < bytes.length
  const buildResult = (
    text: string,
    encoding: string,
    source: DecodedTextResult["source"],
    hadFatalFallback: boolean,
  ): DecodedTextResult => {
    const normalized = normalizeDecodedText(text)
    return {
      text: normalized,
      encoding,
      source,
      hasReplacementChar: hadFatalFallback || normalized.includes("\uFFFD"),
      hasNullByte: normalized.includes("\0"),
    }
  }

  // 1) BOM takes highest precedence.
  let bomEncoding: string | undefined
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    bomEncoding = "utf-16le"
  } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    bomEncoding = "utf-16be"
  } else if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bomEncoding = "utf-8"
  }
  if (bomEncoding) {
    const decoded = tryDecodeWithLabel(decodeBytes, bomEncoding, truncated)
    if (decoded) {
      return buildResult(decoded.text, decoded.encoding, "bom", decoded.hadFatalFallback)
    }
  }

  // 2) Valid HTTP Content-Type charset.
  if (contentTypeCharset) {
    const cleaned = contentTypeCharset.trim().toLowerCase()
    if (cleaned) {
      const decoded = tryDecodeWithLabel(decodeBytes, cleaned, truncated)
      if (decoded) {
        return buildResult(decoded.text, decoded.encoding, "header", decoded.hadFatalFallback)
      }
    }
  }

  // 3) HTML <meta charset> / <meta http-equiv="content-type"> in the first 8 KiB.
  if (sniffMetaCharset) {
    const metaCharset = sniffHtmlMetaCharset(bytes)
    if (metaCharset) {
      const decoded = tryDecodeWithLabel(decodeBytes, metaCharset, truncated)
      if (decoded) {
        return buildResult(decoded.text, decoded.encoding, "meta", decoded.hadFatalFallback)
      }
    }
  }

  // Detect from all bytes before decoding a prefix that can split a character.
  if (truncated) {
    const encoding = isUtf8(bytes) ? "utf-8" : "gbk"
    const decoded = tryDecodeWithLabel(decodeBytes, encoding, true)!
    return buildResult(
      decoded.text,
      decoded.encoding,
      encoding === "utf-8" ? "strict-utf8" : "fallback-gbk",
      decoded.hadFatalFallback,
    )
  }

  // 4) Reuse direct_text decoder (strict UTF-8 -> GBK fallback).
  const fallback = decodeTextBytes(bytes)
  const source: DecodedTextResult["source"] =
    fallback.provenance.evidence === "fallback-guess"
      ? "fallback-gbk"
      : fallback.provenance.evidence === "bom"
        ? "bom"
        : "strict-utf8"
  const hadCorruptBytes =
    fallback.provenance.reviewReason === "corrupt_bytes" ||
    fallback.provenance.reviewReason === "legitimate_replacement_char_present"
  return buildResult(fallback.text, fallback.provenance.encoding, source, hadCorruptBytes)
}

export function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g,
    (full, dec?: string, hex?: string, named?: string) => {
      if (dec !== undefined || hex !== undefined) {
        const codePoint = parseInt(dec ?? hex!, dec !== undefined ? 10 : 16)
        if (
          !Number.isInteger(codePoint) ||
          codePoint < 0 ||
          codePoint > 0x10ffff ||
          (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return full
        }
        return String.fromCodePoint(codePoint)
      }
      if (named !== undefined) {
        const direct = NAMED_ENTITIES[named] ?? NAMED_ENTITIES[named.toLowerCase()]
        if (direct !== undefined) return direct
      }
      return full
    },
  )
}

interface TextNode {
  kind: "text"
  value: string
}

interface ElementNode {
  kind: "element"
  tag: string
  attrs: Record<string, string>
  children: HtmlNode[]
}

type HtmlNode = TextNode | ElementNode

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f"
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  let i = 0
  const len = raw.length
  while (i < len) {
    while (i < len && (isWhitespace(raw[i]) || raw[i] === "/")) i += 1
    if (i >= len) break
    const nameStart = i
    while (
      i < len &&
      !isWhitespace(raw[i]) &&
      raw[i] !== "=" &&
      raw[i] !== ">" &&
      raw[i] !== "/"
    ) {
      i += 1
    }
    const name = raw.slice(nameStart, i).toLowerCase()
    if (!name) {
      i += 1
      continue
    }
    while (i < len && isWhitespace(raw[i])) i += 1
    if (i >= len || raw[i] !== "=") {
      attrs[name] = ""
      continue
    }
    i += 1
    while (i < len && isWhitespace(raw[i])) i += 1
    if (i >= len) {
      attrs[name] = ""
      break
    }
    let value = ""
    if (raw[i] === '"' || raw[i] === "'") {
      const quote = raw[i]
      i += 1
      const valStart = i
      while (i < len && raw[i] !== quote) i += 1
      value = raw.slice(valStart, i)
      if (i < len) i += 1
    } else {
      const valStart = i
      while (i < len && !isWhitespace(raw[i]) && raw[i] !== ">") i += 1
      value = raw.slice(valStart, i)
    }
    attrs[name] = decodeHtmlEntities(value)
  }
  return attrs
}

function findTagEnd(html: string, start: number): number {
  let quote: string | null = null
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i]
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === ">") {
      return i
    }
  }
  return -1
}

function parseHtmlTree(html: string): ElementNode {
  const root: ElementNode = { kind: "element", tag: "#root", attrs: {}, children: [] }
  const stack: ElementNode[] = [root]
  const current = () => stack[stack.length - 1]
  const len = html.length
  let i = 0

  while (i < len) {
    const lt = html.indexOf("<", i)
    if (lt < 0) {
      if (i < len) {
        current().children.push({ kind: "text", value: decodeHtmlEntities(html.slice(i)) })
      }
      break
    }
    if (lt > i) {
      current().children.push({ kind: "text", value: decodeHtmlEntities(html.slice(i, lt)) })
    }
    if (lt + 1 >= len) {
      current().children.push({ kind: "text", value: "<" })
      break
    }

    // Comments
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4)
      i = end < 0 ? len : end + 3
      continue
    }
    // CDATA
    if (html.startsWith("<![CDATA[", lt)) {
      const end = html.indexOf("]]>", lt + 9)
      const content = end < 0 ? html.slice(lt + 9) : html.slice(lt + 9, end)
      current().children.push({ kind: "text", value: content })
      i = end < 0 ? len : end + 3
      continue
    }
    // Declarations / processing instructions
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = html.indexOf(">", lt + 2)
      i = end < 0 ? len : end + 1
      continue
    }

    // Closing tag
    if (html[lt + 1] === "/") {
      const tagStart = lt + 2
      if (tagStart >= len || !isAsciiLetter(html[tagStart])) {
        current().children.push({ kind: "text", value: "</" })
        i = tagStart
        continue
      }
      let pos = tagStart
      while (pos < len && !isWhitespace(html[pos]) && html[pos] !== ">") pos += 1
      const closeTag = html.slice(tagStart, pos).toLowerCase()
      const end = html.indexOf(">", pos)
      i = end < 0 ? len : end + 1
      for (let s = stack.length - 1; s >= 1; s -= 1) {
        if (stack[s].tag === closeTag) {
          stack.length = s
          break
        }
      }
      continue
    }

    // Opening tag (otherwise treat "<" as literal text)
    if (!isAsciiLetter(html[lt + 1])) {
      current().children.push({ kind: "text", value: "<" })
      i = lt + 1
      continue
    }

    let pos = lt + 1
    while (pos < len && !isWhitespace(html[pos]) && html[pos] !== ">" && html[pos] !== "/") {
      pos += 1
    }
    const tag = html.slice(lt + 1, pos).toLowerCase()
    const tagEnd = findTagEnd(html, pos)
    if (tagEnd < 0) {
      current().children.push({ kind: "text", value: decodeHtmlEntities(html.slice(lt)) })
      break
    }
    let rawAttrs = html.slice(pos, tagEnd)
    let selfClosing = false
    const trimmedEnd = rawAttrs.trimEnd()
    if (trimmedEnd.endsWith("/")) {
      selfClosing = true
      rawAttrs = trimmedEnd.slice(0, -1)
    }
    const attrs = parseAttributes(rawAttrs)
    i = tagEnd + 1

    // Close implicit siblings for common unclosed HTML tags.
    if (tag === "tr") {
      while (
        stack.length > 1 &&
        (current().tag === "td" || current().tag === "th")
      ) {
        stack.pop()
      }
      if (stack.length > 1 && current().tag === "tr") stack.pop()
    } else {
      const siblings = IMPLICIT_CLOSE_SIBLINGS.get(tag)
      if (siblings && stack.length > 1 && siblings.has(current().tag)) {
        stack.pop()
      }
    }

    const node: ElementNode = { kind: "element", tag, attrs, children: [] }
    current().children.push(node)

    if (VOID_TAGS.has(tag) || selfClosing) continue

    if (RAW_TEXT_TAGS.has(tag)) {
      const closeRe = new RegExp(`</${tag}(?:\\s[^>]*)?>`, "gi")
      closeRe.lastIndex = i
      const closeMatch = closeRe.exec(html)
      if (closeMatch) {
        i = closeMatch.index + closeMatch[0].length
      } else {
        i = len
      }
      continue
    }

    stack.push(node)
  }

  return root
}

function isHidden(el: ElementNode): boolean {
  if ("hidden" in el.attrs) return true
  const ariaHidden = el.attrs["aria-hidden"]
  return ariaHidden !== undefined && ariaHidden.trim().toLowerCase() === "true"
}

function hasBoilerplateToken(el: ElementNode): boolean {
  const candidates = [el.attrs.class, el.attrs.id]
  for (const attr of candidates) {
    if (!attr) continue
    for (const token of attr.toLowerCase().split(/\s+/)) {
      if (token && BOILERPLATE_TOKENS.has(token)) return true
    }
  }
  return false
}

function containsMainOrArticle(el: ElementNode): boolean {
  for (const child of el.children) {
    if (child.kind !== "element") continue
    if (DROP_TAGS.has(child.tag) || isHidden(child)) continue
    if (child.tag === "main" || child.tag === "article") return true
    if (containsMainOrArticle(child)) return true
  }
  return false
}

function shouldDropElement(el: ElementNode, insideMainOrArticle: boolean): boolean {
  if (DROP_TAGS.has(el.tag)) return true
  if (isHidden(el)) return true
  if (PROTECTED_CONTENT_TAGS.has(el.tag)) return false
  if (BOILERPLATE_TAGS.has(el.tag)) return !containsMainOrArticle(el)
  if (!insideMainOrArticle && SCOPED_BOILERPLATE_TAGS.has(el.tag)) {
    return !containsMainOrArticle(el)
  }
  const role = el.attrs.role?.trim().toLowerCase()
  if (role && BOILERPLATE_ROLES.has(role)) return !containsMainOrArticle(el)
  if (hasBoilerplateToken(el)) return !containsMainOrArticle(el)
  return false
}

function collectElements(
  node: ElementNode,
  predicate: (el: ElementNode) => boolean,
  out: ElementNode[],
): void {
  for (const child of node.children) {
    if (child.kind !== "element") continue
    if (DROP_TAGS.has(child.tag) || isHidden(child)) continue
    if (predicate(child)) out.push(child)
    collectElements(child, predicate, out)
  }
}

function findFirstElement(node: ElementNode, tag: string): ElementNode | undefined {
  for (const child of node.children) {
    if (child.kind !== "element") continue
    if (DROP_TAGS.has(child.tag) || isHidden(child)) continue
    if (child.tag === tag) return child
    const nested = findFirstElement(child, tag)
    if (nested) return nested
  }
  return undefined
}

function extractRawText(node: HtmlNode): string {
  if (node.kind === "text") return node.value
  if (node.tag === "br") return "\n"
  if (DROP_TAGS.has(node.tag) || isHidden(node)) return ""
  return node.children.map(extractRawText).join("")
}

function detectCodeLanguage(pre: ElementNode): string {
  const check = (el: ElementNode): string | undefined => {
    const cls = el.attrs.class
    if (!cls) return undefined
    const match = /(?:^|\s)(?:language|lang)-([\w.+-]+)/i.exec(cls)
    return match?.[1]
  }
  const fromPre = check(pre)
  if (fromPre) return fromPre
  for (const child of pre.children) {
    if (child.kind === "element" && child.tag === "code") {
      const fromCode = check(child)
      if (fromCode) return fromCode
    }
  }
  return ""
}

function longestBacktickRun(value: string): number {
  let max = 0
  let run = 0
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === "`") {
      run += 1
      if (run > max) max = run
    } else {
      run = 0
    }
  }
  return max
}

function collapseInlineWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function escapeTableCell(text: string): string {
  return text.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim()
}

function renderInlineCode(el: ElementNode): string {
  const raw = extractRawText(el).replace(/\r\n?/g, "\n").replace(/\n/g, " ")
  if (!raw.trim()) return ""
  const maxRun = longestBacktickRun(raw)
  const delim = "`".repeat(maxRun + 1)
  const needsPad = raw.startsWith("`") || raw.endsWith("`")
  return needsPad ? `${delim} ${raw} ${delim}` : `${delim}${raw}${delim}`
}

function collectTableRows(table: ElementNode): {
  headerRows: ElementNode[]
  bodyRows: ElementNode[]
} {
  const headerRows: ElementNode[] = []
  const bodyRows: ElementNode[] = []
  const footRows: ElementNode[] = []

  const visitSection = (parent: ElementNode, target: ElementNode[]): void => {
    for (const child of parent.children) {
      if (child.kind !== "element") continue
      if (DROP_TAGS.has(child.tag) || isHidden(child)) continue
      if (child.tag === "tr") {
        target.push(child)
      } else if (child.tag === "thead") {
        visitSection(child, headerRows)
      } else if (child.tag === "tbody") {
        visitSection(child, bodyRows)
      } else if (child.tag === "tfoot") {
        visitSection(child, footRows)
      }
    }
  }

  visitSection(table, bodyRows)
  return { headerRows, bodyRows: [...bodyRows, ...footRows] }
}

function renderTable(table: ElementNode, insideMainOrArticle: boolean): string {
  const { headerRows, bodyRows } = collectTableRows(table)
  const extractRow = (tr: ElementNode): { cells: string[]; hasTh: boolean } => {
    const cells: string[] = []
    let hasTh = false
    for (const child of tr.children) {
      if (child.kind !== "element") continue
      if (child.tag !== "td" && child.tag !== "th") continue
      if (child.tag === "th") hasTh = true
      const raw = renderChildren(child, insideMainOrArticle, 0)
      cells.push(escapeTableCell(raw))
    }
    return { cells, hasTh }
  }

  const parsedHeaders = headerRows.map(extractRow).filter((r) => r.cells.some(Boolean))
  const parsedBody = bodyRows.map(extractRow).filter((r) => r.cells.some(Boolean))
  const allRows = [...parsedHeaders, ...parsedBody]
  if (allRows.length === 0) return ""

  const maxCols = Math.max(...allRows.map((r) => r.cells.length))
  const hasExplicitHeader = parsedHeaders.length > 0 || allRows[0].hasTh
  const consistentWidthCount = allRows.filter((r) => r.cells.length === maxCols).length
  const canEmitPipeTable =
    maxCols >= 2 &&
    allRows.length >= 2 &&
    (hasExplicitHeader || consistentWidthCount >= Math.ceil(allRows.length / 2))

  if (!canEmitPipeTable) {
    return allRows
      .map((r) => r.cells.filter(Boolean).join(" "))
      .filter(Boolean)
      .join("\n")
  }

  const padRow = (cells: string[]): string => {
    const padded = cells.slice(0, maxCols)
    while (padded.length < maxCols) padded.push("")
    return `| ${padded.join(" | ")} |`
  }

  const header = allRows[0].cells
  const data = allRows.slice(1).map((r) => r.cells)
  const separator = `| ${Array.from({ length: maxCols }, () => "---").join(" | ")} |`
  return [padRow(header), separator, ...data.map(padRow)].join("\n")
}

function renderList(
  listEl: ElementNode,
  insideMainOrArticle: boolean,
  listDepth: number,
): string {
  const ordered = listEl.tag === "ol"
  const indent = "  ".repeat(listDepth)
  const lines: string[] = []
  let itemIndex = 1

  for (const child of listEl.children) {
    if (child.kind !== "element") continue
    if (child.tag !== "li") {
      if (!shouldDropElement(child, insideMainOrArticle)) {
        const rendered = renderElement(child, insideMainOrArticle, listDepth).trim()
        if (rendered) lines.push(`${indent}${rendered}`)
      }
      continue
    }
    if (shouldDropElement(child, insideMainOrArticle)) continue

    const inlineNodes: HtmlNode[] = []
    const nestedLists: ElementNode[] = []
    for (const liChild of child.children) {
      if (liChild.kind === "element" && (liChild.tag === "ul" || liChild.tag === "ol")) {
        nestedLists.push(liChild)
      } else {
        inlineNodes.push(liChild)
      }
    }

    const ownText = inlineNodes
      .map((n) => renderNode(n, insideMainOrArticle, listDepth))
      .join("")
    const collapsed = collapseInlineWhitespace(ownText)
    const nestedRendered = nestedLists
      .filter((nl) => !shouldDropElement(nl, insideMainOrArticle))
      .map((nl) => renderList(nl, insideMainOrArticle, listDepth + 1))
      .filter(Boolean)

    if (!collapsed && nestedRendered.length === 0) continue

    const marker = ordered ? `${itemIndex}. ` : "- "
    itemIndex += 1
    if (collapsed) {
      lines.push(`${indent}${marker}${collapsed}`)
    }
    for (const nested of nestedRendered) {
      lines.push(nested)
    }
  }

  return lines.join("\n")
}

function renderChildren(
  el: ElementNode,
  insideMainOrArticle: boolean,
  listDepth: number,
): string {
  return el.children
    .map((child) => renderNode(child, insideMainOrArticle, listDepth))
    .join("")
}

function renderElement(
  el: ElementNode,
  insideMainOrArticle: boolean,
  listDepth: number,
): string {
  if (shouldDropElement(el, insideMainOrArticle)) return ""

  const nextInside = insideMainOrArticle || el.tag === "main" || el.tag === "article"

  if (el.tag === "br") return "\n"
  if (el.tag === "hr") return "\n\n---\n\n"
  if (el.tag === "img") return ""

  if (/^h[1-6]$/.test(el.tag)) {
    const level = Number(el.tag[1])
    const text = collapseInlineWhitespace(renderChildren(el, nextInside, listDepth))
    if (!text) return ""
    return `\n\n${"#".repeat(level)} ${text}\n\n`
  }

  if (el.tag === "pre") {
    const raw = extractRawText(el).replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "")
    if (!raw.trim()) return ""
    const lang = detectCodeLanguage(el)
    const fence = "`".repeat(Math.max(3, longestBacktickRun(raw) + 1))
    return `\n\n${fence}${lang}\n${raw}\n${fence}\n\n`
  }

  if (el.tag === "code") {
    return renderInlineCode(el)
  }

  if (el.tag === "blockquote") {
    const inner = finalizeMarkdown(renderChildren(el, nextInside, listDepth))
    if (!inner) return ""
    const quoted = inner
      .split("\n")
      .map((line) => (line.trim() ? `> ${line}` : ">"))
      .join("\n")
    return `\n\n${quoted}\n\n`
  }

  if (el.tag === "ul" || el.tag === "ol") {
    const rendered = renderList(el, nextInside, listDepth)
    if (!rendered) return ""
    return `\n\n${rendered}\n\n`
  }

  if (el.tag === "table") {
    const rendered = renderTable(el, nextInside)
    if (!rendered) return ""
    return `\n\n${rendered}\n\n`
  }

  if (BLOCK_CONTAINER_TAGS.has(el.tag)) {
    const inner = renderChildren(el, nextInside, listDepth)
    if (!inner.trim()) return ""
    return `\n\n${inner}\n\n`
  }

  return renderChildren(el, nextInside, listDepth)
}

function renderNode(
  node: HtmlNode,
  insideMainOrArticle: boolean,
  listDepth: number,
): string {
  if (node.kind === "text") return node.value
  return renderElement(node, insideMainOrArticle, listDepth)
}

function finalizeMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n")
  const out: string[] = []
  let activeFenceLen = 0
  let blankRun = 0

  for (const line of lines) {
    if (activeFenceLen > 0) {
      out.push(line)
      if (new RegExp("^`{" + activeFenceLen + ",}\\s*$").test(line)) {
        activeFenceLen = 0
        blankRun = 0
      }
      continue
    }

    const fenceOpen = /^(`{3,})([^`]*)$/.exec(line)
    if (fenceOpen) {
      activeFenceLen = fenceOpen[1].length
      out.push(line)
      blankRun = 0
      continue
    }

    const listIndentMatch = /^( +)((?:[-*]|\d+\.)\s.*)$/.exec(line)
    const collapsed = listIndentMatch
      ? `${listIndentMatch[1]}${listIndentMatch[2].replace(/[ \t]+/g, " ").trimEnd()}`
      : line.replace(/[ \t]+/g, " ").trim()
    if (!collapsed) {
      blankRun += 1
      if (blankRun <= 1 && out.length > 0) {
        out.push("")
      }
      continue
    }

    blankRun = 0
    out.push(collapsed)
  }

  while (out.length > 0 && out[out.length - 1] === "") {
    out.pop()
  }
  return out.join("\n")
}

export function extractHtmlMarkdown(
  html: string,
  options?: { maxChars?: number },
): string {
  const tree = parseHtmlTree(html)
  const body = findFirstElement(tree, "body")
  const mains: ElementNode[] = []
  const articles: ElementNode[] = []
  collectElements(tree, (el) => el.tag === "main", mains)
  collectElements(tree, (el) => el.tag === "article", articles)

  let chosen: ElementNode = body ?? tree
  let chosenIsContent = false
  if (mains.length === 1) {
    chosen = mains[0]
    chosenIsContent = true
  } else if (mains.length === 0 && articles.length === 1) {
    chosen = articles[0]
    chosenIsContent = true
  }

  let markdown = finalizeMarkdown(renderChildren(chosen, chosenIsContent, 0))
  if (!markdown && chosen !== (body ?? tree)) {
    markdown = finalizeMarkdown(renderChildren(body ?? tree, false, 0))
  }

  if (options?.maxChars !== undefined && options.maxChars > 0) {
    return markdown.slice(0, options.maxChars)
  }
  return markdown
}

export function extractHtmlText(
  html: string,
  options?: { maxChars?: number },
): string {
  const stripped = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<template\b[\s\S]*?<\/template>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]*>/g, " ")
  const text = decodeHtmlEntities(stripped).replace(/\s+/g, " ").trim()
  if (options?.maxChars !== undefined && options.maxChars > 0) {
    return text.slice(0, options.maxChars)
  }
  return text
}
