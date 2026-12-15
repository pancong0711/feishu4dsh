/**
 * Locate and read an installed dsh host's published type declarations.
 * Shared by the contract gates so they can run against whichever host is
 * installed (or against a package tree named by FEISHU4DSH_DSH_PACKAGES).
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export function findHostPackagesDir(): string | undefined {
  const candidates = [
    process.env.FEISHU4DSH_DSH_PACKAGES,
    join(dirname(process.execPath), '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'),
    join(homedir(), '.npm-global', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'),
    '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai',
    '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai',
  ].filter((entry): entry is string => entry !== undefined && entry !== '')
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'dsh-session', 'lib', 'types', 'types.d.ts'))) return candidate
  }
  return undefined
}

/** Concatenate every published `.d.ts` under one host package's `lib/types`. */
export function readHostTypeTree(hostRoot: string, pkg: string): string {
  const root = join(hostRoot, pkg, 'lib', 'types')
  if (!existsSync(root)) return ''
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.d.ts')) files.push(path)
    }
  }
  walk(root)
  return files.map(file => readFileSync(file, 'utf8')).join('\n')
}

/** Read one exact host `.d.ts` file, or undefined when absent. */
export function readHostTypeFile(hostRoot: string, pkg: string, ...rest: string[]): string | undefined {
  const path = join(hostRoot, pkg, 'lib', 'types', ...rest)
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined
}

/** Read `@deepseek-ai/dsh-agent`'s package version, if visible. */
export function hostVersionOf(hostRoot: string): string | undefined {
  for (const pkg of ['dsh-agent', 'dsh', 'dsh-session']) {
    const path = join(hostRoot, pkg, 'package.json')
    if (!existsSync(path)) continue
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: string }
      if (typeof parsed.version === 'string') return parsed.version
    } catch {
      // Keep looking at the next candidate package.
    }
  }
  return undefined
}

/** Whether the installed host belongs to the dsh 0.3 generation. */
export function isHost030(hostRoot: string): boolean {
  return hostVersionOf(hostRoot)?.startsWith('0.3.') === true
}

/**
 * Resolve one `@deepseek-ai/*` package's published entry from the located host
 * tree, so a spec can exercise REAL host code (e.g. the patch composer) rather
 * than a re-implementation of it.
 * @param hostRoot - the directory returned by {@link findHostPackagesDir}.
 * @param pkg - package basename without the scope, e.g. `cordis-plugin-include`.
 * @returns the absolute `lib/index.js`, or undefined when the host lacks it.
 */
export function hostModuleEntry(hostRoot: string, pkg: string): string | undefined {
  const entry = join(hostRoot, pkg, 'lib', 'index.js')
  return existsSync(entry) ? entry : undefined
}

/** The installed host's dsh major.minor pair, e.g. `[0, 2]`; undefined if unknown. */
export function hostGeneration(hostRoot: string): [number, number] | undefined {
  const version = hostVersionOf(hostRoot)
  if (version === undefined) return undefined
  const parts = version.split('.')
  const major = Number(parts[0])
  const minor = Number(parts[1])
  return Number.isFinite(major) && Number.isFinite(minor) ? [major, minor] : undefined
}
