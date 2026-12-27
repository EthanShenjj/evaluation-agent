// From the EvalKit root, run with node --import tsx <path-to-this-file> > <new-records.json>.
import { spawnSync } from 'node:child_process'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
const { datasetSchema, recordSchema, evaluate } = createRequire(import.meta.url)('../../lib/engine.ts')
const cases = JSON.parse(readFileSync(new URL('cli-cases.json', import.meta.url), 'utf8'))
const dataset = datasetSchema.parse({ name: 'Engage CLI', cases })
const home = mkdtempSync(join(tmpdir(), 'engage-test-'))
const env = {
  PATH: process.env.PATH, HOME: home, TE_TOKEN: 'local-fixture',
  NODE_OPTIONS: '--import=' + new URL('local-mcp.mjs', import.meta.url).href
}
const allowed = new Set(['+task_detail', '+task_list', '+channel_list', '+flow_detail',
  '+save_task', '+build_task_save_guide', '+task_data_overview', '+config_item_trigger_report'])
function run(input) {
  // Only accept the narrow grammar in the case file. Never evaluate a shell command.
  const parts = input.match(/'[^']*'|[^\s']+/g) ?? []
  const dry = parts[1] === '--dry-run'
  const [domain, command, ...flags] = parts.slice(dry ? 2 : 1)
  if (parts.join(' ') !== input || parts[0] !== 'ae-cli' || domain !== 'engage' ||
      !allowed.has(command) || (!dry && command !== '+task_detail') ||
      flags.length % 2 || !flags.every((v,i) => i % 2
        ? /^('[^']*'|[a-zA-Z0-9_-]+)$/.test(v) && !v.startsWith('-')
        : /^--(project_id|task_id|req|provider_list|channel_status|config_id|start_time|end_time|template_id_list|strategy_id_list|flow_uuid|data_dim_type|push_language_code)$/.test(v)))
    throw Error('Unsupported case input')
  const argv = ['--no-update-check', '--host', 'https://engage.invalid',
    ...(dry ? ['--dry-run'] : []), 'engage', command,
    ...flags.map(v => v.startsWith("'") ? v.slice(1,-1) : v)]
  return spawnSync('ae-cli', argv, { env, cwd: home, timeout: 15000, encoding: 'utf8' })
}
function flatten(result, obj, prefix = '') {
  for (const [k,v] of Object.entries(obj)) {
    const key = prefix + k
    if (Array.isArray(v)) result[key] = JSON.stringify(v)
    else if (v !== null && typeof v === 'object') flatten(result, v, key + '.')
    else result[key] = v
  }
}
try {
  const version = spawnSync('ae-cli', ['--no-update-check','--version'], { env, cwd: home, encoding: 'utf8', timeout: 10000 })
  if (version.status !== 0) throw version.error ?? Error('Cannot get ae-cli version')
  const records = dataset.cases.map(({id,input}) => {
    const start = performance.now()
    const p = run(input)
    const r = { caseId:id, attempt:1, ms:Math.round(performance.now()-start), tokens:0,
      cost:0, trace:[], outcome:{ exit_code:p.status, version:version.stdout.trim() } }
    try {
      if (p.error) throw p.error
      const raw = JSON.parse(p.status === 0 ? p.stdout : p.stderr)
      const out = r.outcome
      out.ok = raw.ok
      if (raw.error) flatten(out, raw.error, 'error.')
      if (raw.data?.body) {
        const { serviceName,toolName,arguments:args } = raw.data.body
        Object.assign(out,{method:raw.data.method,serviceName,toolName})
        flatten(out,args)
      } else if (raw.data) flatten(out,raw.data,'data.')
    } catch (err) {
      r.error = 'CLI execution or JSON parse error: ' + err.name
    }
    return recordSchema.parse(r)
  })
  const trials = evaluate(dataset,1,records)
  process.stdout.write(JSON.stringify(records,null,2) + '\n')
  const failures = trials.filter(t=>!t.passed)
  console.error('ae-cli %s | %d/%d passed',version.stdout.trim(),trials.length-failures.length,trials.length)
  for (const t of failures) console.error(t.caseId,t.checks.filter(c=>!c.ok))
  if (failures.length) process.exitCode = 1
} finally {
  rmSync(home, { recursive:true, force:true })
}
