/**
 * Shared 0600 env-file loading for standalone connectors.
 *
 * Companion processes pass only a path; the connector reads and validates the
 * file. No parsed secret values are ever returned to the caller that supplied
 * the path.
 * @module feishu4dsh/platforms/env-file
 */

import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

export type ConnectorEnvFileErrorCode = 'config_invalid' | 'config_file_insecure'

export class ConnectorEnvFileError extends Error {
  constructor(message: string, readonly code: ConnectorEnvFileErrorCode = 'config_invalid') {
    super(message)
    this.name = 'ConnectorEnvFileError'
  }
}

/** Parse dotenv-style key/value content without interpolation or side effects. */
export function parseConnectorEnvFile(text: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (match === null) continue
    const name = match[1]
    if (name === undefined) continue
    let value = match[2]?.trim() ?? ''
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    result[name] = value
  }
  return result
}

/** Load one explicit 0600 env file. */
export async function loadConnectorEnvFile(path: string): Promise<Record<string, string>> {
  if (!isAbsolute(path)) throw new ConnectorEnvFileError('connector env file path must be absolute')
  let info
  try {
    info = await stat(path)
  } catch (error) {
    throw new ConnectorEnvFileError(`connector env file is unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!info.isFile()) throw new ConnectorEnvFileError('connector env file must be a regular file')
  if ((info.mode & 0o077) !== 0) {
    throw new ConnectorEnvFileError('connector env file must not be readable by group or others', 'config_file_insecure')
  }
  try {
    return parseConnectorEnvFile(await readFile(path, 'utf8'))
  } catch (error) {
    throw new ConnectorEnvFileError(`connector env file could not be read: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export interface ResolvedConnectorEnvironment {
  readonly env: Record<string, string | undefined>
  readonly envFile?: string
}

/**
 * Merge an explicit env file over process environment.
 *
 * Selection precedence: argument > namespaced env pointer > process.env only.
 * File values win over inherited process values.
 */
export async function resolveConnectorEnvironmentAt(
  inputEnv: Record<string, string | undefined>,
  envFile: string | undefined,
  envFilePointer: string,
): Promise<ResolvedConnectorEnvironment> {
  const selected = envFile?.trim() || inputEnv[envFilePointer]?.trim() || ''
  if (selected === '') return { env: inputEnv }
  const fileEnv = await loadConnectorEnvFile(selected)
  return { env: { ...inputEnv, ...fileEnv, [envFilePointer]: selected }, envFile: selected }
}
