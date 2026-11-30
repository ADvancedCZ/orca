import { request } from 'node:http'
import { parseAgentHookEndpointFile } from '../../shared/agent-hook-listener/transport/agent-hook-endpoint-file'
import {
  ANTIGRAVITY_STATUSLINE_PATH,
  readAntigravityStatusLine
} from '../../shared/agent-usage/rate-limits/antigravity-usage'
import { readNodeFileWithinLimit } from '../../shared/file-content/node-bounded-file-reader'
import { readStdin } from '../arguments/flag-or-stdin-payload'

async function hookEndpoint() {
  const path = process.env.ORCA_AGENT_HOOK_ENDPOINT
  if (path) {
    try {
      const { buffer } = await readNodeFileWithinLimit(path, 4096, { regularFileOnly: true })
      return parseAgentHookEndpointFile(buffer.toString('utf8'))
    } catch {
      // The original PTY coordinates still work if the endpoint file has not appeared yet.
    }
  }
  return { port: process.env.ORCA_AGENT_HOOK_PORT, token: process.env.ORCA_AGENT_HOOK_TOKEN }
}

export async function reportAntigravityStatusLine(): Promise<void> {
  if (!process.env.ORCA_PANE_KEY || process.stdin.isTTY) {
    return
  }
  try {
    const reading = readAntigravityStatusLine(
      JSON.parse(await readStdin('status line', 256 * 1024))
    )
    if (!reading) {
      return
    }
    const { port, token } = await hookEndpoint()
    if (!port || !/^\d{1,5}$/.test(port) || Number(port) > 65535 || !token) {
      return
    }
    // The CLI also receives paths, conversation titles and spending estimates; keep those private.
    const quota = Object.fromEntries(
      reading.buckets.map(({ name, remainingFraction, remainingAmount, resetsAt }) => [
        name,
        {
          remaining_fraction: remainingFraction,
          remaining_amount: remainingAmount,
          reset_time: resetsAt === null ? null : new Date(resetsAt).toISOString()
        }
      ])
    )
    await new Promise<void>((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port: Number(port),
          path: ANTIGRAVITY_STATUSLINE_PATH,
          method: 'POST',
          agent: false,
          signal: AbortSignal.timeout(1500),
          headers: { 'content-type': 'application/json', 'x-orca-agent-hook-token': token }
        },
        (response) => {
          response.resume()
          resolve()
        }
      )
      req.on('error', reject)
      req.end(JSON.stringify({ product: 'antigravity', email: reading.email, quota }))
    })
  } catch {
    // agy disables a user's status line after repeated failures, including while Orca is closed.
  }
}
