const BARE_LEADING_SECTION_RE =
  /^\s*(\d+\.\d+(?:\.\d+)?)(?=\s|[\u3400-\u9fff])(?!\s*(?:倍|元|万元|%|％|ms\b|s\b|秒|分钟|小时|天|GB\b|MB\b|KB\b|kB\b|px\b|版本|版|versions?\b|release\b|upgrade\b))/i

/** A dotted numeric prefix indicates a section unless its immediate context signals a value or version. */
export function getBareLeadingSectionRef(text: string): string | undefined {
  const ref = BARE_LEADING_SECTION_RE.exec(text)?.[1]
  if (!ref || /^\s*\d+(?:\.\d+){3,}\b/.test(text)) return undefined
  return ref
}
