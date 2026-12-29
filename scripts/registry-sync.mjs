import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const REPO_ROOT = path.resolve(import.meta.dirname, "..")
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".next", "build", "trash"])

function git(args, cwd = REPO_ROOT) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"))
}

function parseArgs(argv) {
  const [command = "status", ...rest] = argv
  const opts = { command, items: [], repo: null, root: process.env.SRC || path.join(os.homedir(), "src"), dryRun: false }

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === "--repo" && rest[i + 1]) opts.repo = rest[++i]
    else if (arg === "--root" && rest[i + 1]) opts.root = path.resolve(rest[++i])
    else if (arg === "--dry-run") opts.dryRun = true
    else if (!arg.startsWith("-")) opts.items.push(arg)
  }
  return opts
}

function loadRegistryItems() {
  const registry = readJson(path.join(REPO_ROOT, "registry.json"))
  const items = new Map()
  for (const item of registry.items) {
    items.set(
      item.name,
      item.files.map((f) => ({
        registryPath: f.path,
        relPath: f.target.replace(`components/soleone/${item.name}/`, ""),
      })),
    )
  }
  return items
}

function findDependentRepos(rootDir, repoFilter) {
  const repos = []

  function walk(dir, depth) {
    if (depth > 3) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }

    const componentsJson = path.join(dir, "components.json")
    if (dir !== REPO_ROOT && existsSync(componentsJson)) {
      try {
        const config = readJson(componentsJson)
        const soleoneUrl = config.registries?.["@soleone"]
        if (typeof soleoneUrl === "string" && soleoneUrl.includes("shadcn-components")) {
          const name = path.basename(dir)
          if (!repoFilter || name === repoFilter) {
            const soleoneDir = findSoleoneDir(dir)
            if (soleoneDir) repos.push({ name, dir, config, soleoneDir })
          }
          return
        }
      } catch {
        // Ignore malformed components.json in unrelated repos.
      }
    }

    for (const entry of entries) {
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
        walk(path.join(dir, entry.name), depth + 1)
      }
    }
  }

  walk(rootDir, 0)
  return repos.sort((a, b) => a.name.localeCompare(b.name))
}

function findSoleoneDir(repoDir) {
  for (const rel of ["src/components/soleone", "components/soleone", "app/components/soleone"]) {
    const full = path.join(repoDir, rel)
    if (existsSync(full) && statSync(full).isDirectory()) return full
  }
  return null
}

function normalizeSource(source, { rsc, aliases }) {
  let text = source.replace(/\r\n/g, "\n")

  if (rsc === false) {
    text = text.replace(/^\s*["']use client["'];?\n+/, "")
  }

  // shadcn drops comments that appear before a file's first statement on install.
  text = text.replace(/^(?:\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\n?))+\s*/, "")

  // Normalize utils import ("cn" vs "@/lib/utils" vs custom alias).
  const utilsAlias = aliases?.utils
  if (utilsAlias && utilsAlias !== "@/lib/utils") {
    text = text.replaceAll(`"${utilsAlias}"`, '"@/lib/utils"').replaceAll(`'${utilsAlias}'`, "'@/lib/utils'")
  }
  text = text.replaceAll('from "cn"', 'from "@/lib/utils"').replaceAll("from 'cn'", "from '@/lib/utils'")

  for (const [key, canonical] of [
    ["ui", "@/components/ui"],
    ["components", "@/components"],
    ["lib", "@/lib"],
    ["hooks", "@/hooks"],
  ]) {
    const custom = aliases?.[key]
    if (custom && custom !== canonical) {
      text = text.replaceAll(`"${custom}/`, `"${canonical}/`).replaceAll(`'${custom}/`, `'${canonical}/`)
    }
  }

  return text.trimEnd()
}

function loadItemHistory(itemName, files) {
  const itemDir = `registry/soleone/${itemName}`
  const log = git(["log", "--format=%H", "--", itemDir]).trim()
  const commits = log ? log.split("\n") : []

  return commits.map((sha) => {
    const contents = new Map()
    for (const file of files) {
      try {
        contents.set(file.relPath, git(["show", `${sha}:${file.registryPath}`]))
      } catch {
        // File did not exist at this commit.
      }
    }
    return { sha, contents }
  })
}

function readInstalledFiles(itemDir) {
  const files = new Map()

  function walk(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(full, rel)
      else files.set(rel, readFileSync(full, "utf8"))
    }
  }

  walk(itemDir, "")
  return files
}

function diffAgainstCommit(installed, commitContents, normOpts) {
  const changed = []
  const allPaths = new Set([...installed.keys(), ...commitContents.keys()])
  for (const rel of allPaths) {
    const local = installed.get(rel)
    const upstream = commitContents.get(rel)
    if (local === undefined || upstream === undefined) {
      changed.push(rel)
      continue
    }
    if (normalizeSource(local, normOpts) !== normalizeSource(upstream, normOpts)) {
      changed.push(rel)
    }
  }
  return changed.sort()
}

function checkItem(installed, history, normOpts) {
  if (history.length === 0) return { state: "unknown" }

  const latest = history[0]
  const latestDiff = diffAgainstCommit(installed, latest.contents, normOpts)
  if (latestDiff.length === 0) {
    return { state: "current", sha: latest.sha }
  }

  for (let i = 1; i < history.length; i++) {
    if (diffAgainstCommit(installed, history[i].contents, normOpts).length === 0) {
      return { state: "behind", commitsBehind: i, installedSha: history[i].sha, latestSha: latest.sha }
    }
  }

  return { state: "diverged", files: latestDiff, latestSha: latest.sha }
}

function checkRegistryPushState() {
  const warnings = []
  const dirty = git(["status", "--porcelain", "--", "registry", "public/r"]).trim()
  if (dirty) warnings.push("Uncommitted changes in registry/ or public/r/ (run pnpm registry:build and commit first).")

  try {
    const ahead = Number(git(["rev-list", "--count", "origin/main..HEAD"]).trim())
    if (ahead > 0) warnings.push(`HEAD is ${ahead} commit(s) ahead of origin/main; push main before updating consumers.`)
  } catch {
    // origin/main not available.
  }
  return warnings
}

function runStatus(repos, registryItems, itemFilter) {
  const historyCache = new Map()
  const results = []
  let totalCurrent = 0
  let totalBehind = 0
  let totalDiverged = 0

  for (const repo of repos) {
    const installedNames = readdirSync(repo.soleoneDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && registryItems.has(e.name))
      .map((e) => e.name)
      .filter((name) => itemFilter.length === 0 || itemFilter.includes(name))
      .sort()

    if (installedNames.length === 0) continue

    const normOpts = { rsc: repo.config.rsc, aliases: repo.config.aliases }
    const itemResults = []

    for (const itemName of installedNames) {
      if (!historyCache.has(itemName)) {
        historyCache.set(itemName, loadItemHistory(itemName, registryItems.get(itemName)))
      }
      const installed = readInstalledFiles(path.join(repo.soleoneDir, itemName))
      const status = checkItem(installed, historyCache.get(itemName), normOpts)
      itemResults.push({ itemName, ...status })

      if (status.state === "current") totalCurrent++
      else if (status.state === "behind") totalBehind++
      else if (status.state === "diverged") totalDiverged++
    }

    results.push({ repo, itemResults })
  }

  for (const { repo, itemResults } of results) {
    const relRepo = path.relative(os.homedir(), repo.dir)
    console.log(`\n${repo.name}  (~/${relRepo})`)

    const current = itemResults.filter((r) => r.state === "current")
    const nonCurrent = itemResults.filter((r) => r.state !== "current")

    for (const r of nonCurrent) {
      const label = r.itemName.padEnd(18)
      if (r.state === "behind") {
        console.log(`  ${label} behind ${r.commitsBehind}   (${r.installedSha.slice(0, 7)} -> ${r.latestSha.slice(0, 7)})`)
      } else if (r.state === "diverged") {
        console.log(`  ${label} diverged   (${r.files.join(", ")})`)
      }
    }

    if (current.length === itemResults.length) {
      console.log(`  all ${current.length} current (${current.map((r) => r.itemName).join(", ")})`)
    } else if (current.length > 0) {
      console.log(`  + ${current.length} current (${current.map((r) => r.itemName).join(", ")})`)
    }
  }

  const total = totalCurrent + totalBehind + totalDiverged
  console.log(`\n${results.length} repos, ${total} installs: ${totalCurrent} current, ${totalBehind} behind, ${totalDiverged} diverged`)
  return results
}

function getUiDir(repo) {
  for (const rel of ["src/components/ui", "components/ui", "app/components/ui"]) {
    const full = path.join(repo.dir, rel)
    if (existsSync(full)) return rel
  }
  return null
}

function runUpdate(repos, registryItems, opts) {
  const warnings = checkRegistryPushState()
  for (const w of warnings) console.warn(`Warning: ${w}`)
  if (warnings.length > 0 && !opts.dryRun) {
    console.error("Aborting update. Push main first, or re-run with --dry-run to preview.")
    process.exit(1)
  }

  const results = runStatus(repos, registryItems, opts.items)
  const plan = results
    .map(({ repo, itemResults }) => ({
      repo,
      behind: itemResults.filter((r) => r.state === "behind").map((r) => r.itemName),
    }))
    .filter((entry) => entry.behind.length > 0)

  if (plan.length === 0) {
    console.log("\nNothing to update.")
    return
  }

  console.log("")
  for (const { repo, behind } of plan) {
    const targets = behind.map((name) => `@soleone/${name}`)
    if (opts.dryRun) {
      console.log(`[dry-run] ${repo.name}: pnpm dlx shadcn add ${targets.join(" ")} --overwrite --yes`)
      continue
    }

    const soleoneRel = path.relative(repo.dir, repo.soleoneDir)
    const dirtySoleone = git(["status", "--porcelain", "--", soleoneRel], repo.dir).trim()
    if (dirtySoleone) {
      console.warn(`Skipping ${repo.name}: uncommitted changes in ${soleoneRel}`)
      continue
    }

    const uiRel = getUiDir(repo)
    const uiDirtyBefore = uiRel ? git(["status", "--porcelain", "--", uiRel], repo.dir).trim() : ""

    console.log(`Updating ${repo.name}: ${targets.join(", ")}`)
    execFileSync("pnpm", ["dlx", "shadcn", "add", ...targets, "--overwrite", "--yes"], {
      cwd: repo.dir,
      stdio: "inherit",
    })

    // Preserve customized components/ui/* files when they were clean before the update.
    if (uiRel && !uiDirtyBefore) {
      const uiDirtyAfter = git(["status", "--porcelain", "--", uiRel], repo.dir).trim()
      if (uiDirtyAfter) {
        git(["checkout", "--", uiRel], repo.dir)
        console.log(`  restored ${uiRel}/ (use shadcn add without --overwrite if you want ui primitive updates)`)
      }
    }
  }
}

const opts = parseArgs(process.argv.slice(2))
const registryItems = loadRegistryItems()
const repos = findDependentRepos(opts.root, opts.repo)

if (opts.command === "status") {
  runStatus(repos, registryItems, opts.items)
} else if (opts.command === "update") {
  runUpdate(repos, registryItems, opts)
} else {
  console.error("Usage: node scripts/registry-sync.mjs <status|update> [item...] [--repo <name>] [--root <dir>] [--dry-run]")
  process.exit(1)
}
