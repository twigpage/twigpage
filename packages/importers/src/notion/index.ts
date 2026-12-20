import type { SourceImporter } from '../common/source.ts'
import { API_URL, ApiClient } from './client.ts'
import { parseAddress } from './ids.ts'
import { runImport } from './importer.ts'

export { API_URL, API_VERSION, ApiClient, ApiError, type ClientOptions } from './client.ts'
export { normaliseId, parseAddress, sourceUrl } from './ids.ts'
export { type ImportOptions, type ImportResult, runImport } from './importer.ts'

export const importer: SourceImporter = {
  name: 'Notion',
  apiUrl: API_URL,
  validRoot: (root) => parseAddress(root) !== null,
  async run(options) {
    const client = new ApiClient({
      token: options.token,
      fetch: options.fetch,
      ...(options.apiUrl ? { baseUrl: options.apiUrl } : {}),
      ...(options.maxFileBytes ? { maxFileBytes: options.maxFileBytes } : {}),
      ...(options.requestsPerSecond ? { requestsPerSecond: options.requestsPerSecond } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    return runImport({
      client,
      target: options.target,
      checkpoints: options.checkpoints,
      roots: options.roots,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    })
  },
}
