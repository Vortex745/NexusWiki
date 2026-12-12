const { readdirSync, readFileSync, statSync } = require("node:fs")
const { extname, join, relative, resolve } = require("node:path")
const ts = require("typescript")

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"])
const TEST_FILE_PATTERN = /\.(test|spec)\.[^.]+$/
const DEFAULT_TARGETS = ["frontend/src", "src/frontend"]
const MAX_LAYOUT_EFFECT_CALLS = 42

// Vendored Arc UI motion components: frozen at their inherited useEffect counts
// (only decreases allowed; adding any new useEffect fails CI).
const ARC_FROZEN_CALL_CAPS = {
  "frontend/src/components/arc/alert/alert.tsx": 1,
  "frontend/src/components/arc/badge/badge.tsx": 1,
  "frontend/src/components/arc/bar-chart/bar-chart.tsx": 7,
  "frontend/src/components/arc/button/button.tsx": 1,
  "frontend/src/components/arc/card/card.tsx": 2,
  "frontend/src/components/arc/dropdown-menu/dropdown-menu.tsx": 1,
  "frontend/src/components/arc/empty-state/empty-state.tsx": 1,
  "frontend/src/components/arc/expanding-button-group/expanding-button-group.tsx": 2,
  "frontend/src/components/arc/file-dropzone/file-dropzone.tsx": 5,
  "frontend/src/components/arc/input/input.tsx": 1,
  "frontend/src/components/arc/number-field/number-field.tsx": 1,
  "frontend/src/components/arc/password-field/password-field.tsx": 1,
  "frontend/src/components/arc/progress/progress.tsx": 1,
  "frontend/src/components/arc/radio-group/radio-group.tsx": 1,
  "frontend/src/components/arc/segmented-control/segmented-control.tsx": 1,
  "frontend/src/components/arc/skeleton/skeleton.tsx": 1,
  "frontend/src/components/arc/split-button/split-button.tsx": 1,
  "frontend/src/components/arc/switch/switch.tsx": 1,
  "frontend/src/components/arc/textarea/textarea.tsx": 1,
  "frontend/src/components/arc/theme-switch/theme-switch.tsx": 1,
  "frontend/src/components/arc/toast/toast.tsx": 2,
  "frontend/src/components/arc/tooltip/tooltip.tsx": 1,
  "frontend/src/components/arc/user-menu/user-menu.tsx": 4,
}

function collectFiles(targetPath, out) {
  let stats
  try {
    stats = statSync(targetPath)
  } catch {
    return
  }
  if (stats.isFile()) {
    if (SOURCE_EXTENSIONS.has(extname(targetPath)) && !TEST_FILE_PATTERN.test(targetPath)) {
      out.push(targetPath)
    }
    return
  }
  if (!stats.isDirectory()) return
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue
    collectFiles(join(targetPath, entry.name), out)
  }
}

function scriptKindFor(filePath) {
  switch (extname(filePath)) {
    case ".tsx":
      return ts.ScriptKind.TSX
    case ".jsx":
      return ts.ScriptKind.JSX
    case ".js":
    case ".mjs":
    case ".cjs":
      return ts.ScriptKind.JS
    default:
      return ts.ScriptKind.TS
  }
}

function getPropertyNameText(node) {
  if (!node) return ""
  if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text
  }
  return ""
}

function checkFile(filePath, repoRoot) {
  const content = readFileSync(filePath, "utf8")
  const relPath = relative(repoRoot, filePath).replace(/\\/g, "/")
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKindFor(filePath))
  const occurrences = []
  let usageCount = 0
  let layoutEffectCount = 0
  const importedAliases = new Set()

  function report(node, detail, isUsage) {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    occurrences.push(`${relPath}:${line + 1}:${character + 1} ${detail}`)
    if (isUsage) usageCount++
  }

  function visit(node) {
    if (ts.isTypeNode(node)) return

    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      const specifier = getPropertyNameText(node.moduleSpecifier)
      const namedBindings = node.importClause?.namedBindings
      if (specifier === "react" && namedBindings && ts.isNamedImports(namedBindings)) {
        for (const element of namedBindings.elements) {
          if (element.isTypeOnly) continue
          const importedName = (element.propertyName ?? element.name).text
          if (importedName === "useEffect") {
            importedAliases.add(element.name.text)
            report(element, 'Forbidden import of "useEffect" from "react"', false)
          }
        }
      }
    }

    if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      getPropertyNameText(node.moduleSpecifier) === "react" &&
      node.exportClause &&
      ts.isNamedExports(node.exportClause)
    ) {
      for (const element of node.exportClause.elements) {
        if (element.isTypeOnly) continue
        const exportedName = (element.propertyName ?? element.name).text
        if (exportedName === "useEffect") {
          report(element, 'Forbidden re-export of "useEffect" from "react"', true)
        }
      }
    }

    if (ts.isPropertyAccessExpression(node) && node.name.text === "useEffect") {
      report(node.name, 'Forbidden "useEffect" property access', true)
    }

    if (
      ts.isElementAccessExpression(node) &&
      node.argumentExpression &&
      getPropertyNameText(node.argumentExpression) === "useEffect"
    ) {
      report(node.argumentExpression, 'Forbidden "useEffect" property access', true)
    }

    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const boundProp = node.propertyName
        ? getPropertyNameText(node.propertyName)
        : ts.isIdentifier(node.name)
          ? node.name.text
          : ""
      if (boundProp === "useEffect") {
        report(node, 'Forbidden destructuring of "useEffect"', true)
      }
    }

    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression)) {
        const callee = node.expression.text
        if (callee === "useEffect" || importedAliases.has(callee)) {
          report(node.expression, 'Forbidden "useEffect" call', true)
        } else if (callee === "useLayoutEffect") {
          layoutEffectCount++
        }
      } else if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "useLayoutEffect") {
        layoutEffectCount++
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)

  const frozenCap = ARC_FROZEN_CALL_CAPS[relPath]
  if (frozenCap !== undefined) {
    if (usageCount > frozenCap) {
      return {
        violations: [
          `${relPath}: vendored Arc file exceeded frozen useEffect cap (${usageCount} > ${frozenCap})`,
          ...occurrences,
        ],
        arcFrozenCalls: usageCount,
        layoutEffectCount,
      }
    }
    return { violations: [], arcFrozenCalls: usageCount, layoutEffectCount }
  }

  return { violations: occurrences, arcFrozenCalls: 0, layoutEffectCount }
}

const repoRoot = resolve(__dirname, "..")
const cliTargets = process.argv.slice(2)
const isDefaultRun = cliTargets.length === 0
const targets = (isDefaultRun ? DEFAULT_TARGETS : cliTargets).map((target) => resolve(repoRoot, target))

const files = []
for (const target of targets) {
  collectFiles(target, files)
}
files.sort()

const violations = []
let totalArcFrozenCalls = 0
let totalLayoutEffectCalls = 0
for (const filePath of files) {
  const result = checkFile(filePath, repoRoot)
  violations.push(...result.violations)
  totalArcFrozenCalls += result.arcFrozenCalls
  totalLayoutEffectCalls += result.layoutEffectCount
}

if (isDefaultRun && totalLayoutEffectCalls > MAX_LAYOUT_EFFECT_CALLS) {
  violations.push(
    `frontend/src: useLayoutEffect count (${totalLayoutEffectCalls}) exceeded baseline cap (${MAX_LAYOUT_EFFECT_CALLS}); do not migrate useEffect into useLayoutEffect`,
  )
}

if (violations.length > 0) {
  for (const line of violations) {
    console.error(line)
  }
  console.error(
    `\nFound ${violations.length} forbidden useEffect violation(s) across ${files.length} frontend file(s) (Arc frozen: ${totalArcFrozenCalls}/39, useLayoutEffect: ${totalLayoutEffectCalls}/${MAX_LAYOUT_EFFECT_CALLS}).`,
  )
  process.exit(1)
}

console.log(
  `Checked ${files.length} frontend file(s): 0 disallowed useEffect violations (Arc frozen: ${totalArcFrozenCalls}/39, useLayoutEffect: ${totalLayoutEffectCalls}/${MAX_LAYOUT_EFFECT_CALLS}).`,
)
