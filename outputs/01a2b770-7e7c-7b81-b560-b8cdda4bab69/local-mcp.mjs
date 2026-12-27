// Preloaded only in the test subprocess. Never forward a request to a real server.
import { isDeepStrictEqual } from 'node:util'
const host = 'https://engage.invalid'
globalThis.fetch = async (url, init) => {
  if (url === host + '/v1/ta/mcp/token/generate' && init.method === 'GET')
    return Response.json({ return_code: 0, data: { userSecret: 'local-fixture' } })
  if (url !== host + '/mcp/engage/http/task' || init.method !== 'POST')
    throw Error('Unexpected fetch in local test')
  const { method, id, params } = JSON.parse(init.body)
  const taskId = params.arguments?.taskId
  if (method !== 'tools/call' || params.name !== 'query_task_detail' ||
      !isDeepStrictEqual(params.arguments, { projectId: 901, taskId }))
    throw Error('Unexpected fixture request')
  if (taskId === 'T-403')
    return Response.json({ message: 'Fixture access denied' }, { status: 403 })
  if (taskId !== 'T-01') throw Error('Unknown fixture')
  const text = JSON.stringify({ taskId, taskName: '回访草稿', mappingStatus: 0 })
  return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } })
}
