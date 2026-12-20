import { parseDocument } from 'yaml'
import type { ConfigurationDiagnostic } from '../../shared/configuration.ts'

export const maximumConfigurationBytes = 256 * 1024

export class YamlConfigurationError extends Error {
  constructor(readonly diagnostics: ConfigurationDiagnostic[]) {
    super(diagnostics.map((item) => `${item.path || '/'}: ${item.message}`).join('；'))
  }
}

/** Parse untrusted YAML data without constructing custom tags or executable values. */
export function parseYaml(source: string, path: string): unknown {
  if (typeof source !== 'string' || Buffer.byteLength(source, 'utf8') > maximumConfigurationBytes)
    throw new YamlConfigurationError([{ path, message: 'YAML 必须小于 256 KiB' }])
  if (source.includes('\0')) throw new YamlConfigurationError([{ path, message: 'YAML 不能包含空字节' }])
  const document = parseDocument(source, {
    prettyErrors: false,
    uniqueKeys: true,
    strict: true,
    schema: 'core',
  })
  if (document.errors.length || document.warnings.length) {
    throw new YamlConfigurationError(
      [...document.errors, ...document.warnings].map((error) => ({
        path,
        message: error.message.slice(0, 500),
      })),
    )
  }
  return document.toJS({ maxAliasCount: 20, mapAsMap: false })
}
