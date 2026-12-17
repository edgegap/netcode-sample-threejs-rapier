#!/usr/bin/env node
// Sets up Rapier Arena on your Edgegap account with API v3, no dashboard steps:
//   registry -> short-lived push credentials -> docker build + push -> app + app version -> deployment -> wss address.
//
//   export EDGEGAP_API_TOKEN="token <your API token>"   # Edgegap dashboard > Account > API tokens
//   node scripts/edgegap-setup.mjs
//
// Options (env fallback): --app (EDGEGAP_APP, default rapier-arena), --version tag (default: UTC YYYYMMDD-HHMM),
// --skip-image (reuse --version, no docker), --no-deploy (stop after the app version),
// --stop <request id> (stop a deployment). Idempotent: reuses the registry and the app; an existing version
// with the same tag is kept. The deployment address is printed only, never written to tracked files.
// Needs Node.js 22 and Docker (unless --skip-image).
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    app: { type: 'string', default: process.env.EDGEGAP_APP ?? 'rapier-arena' },
    version: { type: 'string' },
    'skip-image': { type: 'boolean', default: false },
    'no-deploy': { type: 'boolean', default: false },
    stop: { type: 'string' },
  },
})
if (!process.env.EDGEGAP_API_TOKEN) throw new Error('Set EDGEGAP_API_TOKEN (the value starts with "token ").')
let auth = process.env.EDGEGAP_API_TOKEN
if (!/^(token|Bearer) /.test(auth)) auth = `token ${auth}`

const API = 'https://api.edgegap.com'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ICON = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

async function api(method, url, body, okCodes = []) {
  let res
  for (let attempt = 0; ; attempt++) {
    res = await fetch(API + url, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (res.status !== 429 || attempt >= 6) break
    await sleep((Number(res.headers.get('retry-after')) || 5) * 1000)
  }
  const text = await res.text()
  if (!res.ok && !okCodes.includes(res.status)) throw new Error(`${method} ${url} -> ${res.status} ${text}`)
  return { status: res.status, data: text ? JSON.parse(text) : {} }
}

if (values.stop) {
  await api('DELETE', `/v1/stop/${values.stop}`, undefined, [404, 410])
  console.log(`deployment ${values.stop} stopped`)
  process.exit(0)
}

const tag = values.version ?? new Date().toISOString().replace(/[-:]/g, '').replace(/^(\d{8})T(\d{4}).*/, '$1-$2')

// 1. Registry (POST is idempotent and takes no body)
const reg = (await api('POST', '/v3/container-registry')).data
const host = reg.registry_host
const project = reg.project
console.log(`registry: ${host}/${project}`)

// 2. App (409 = it exists)
await api('POST', '/v1/app', { name: values.app, is_active: true, image: ICON }, [409])
console.log(`app: ${values.app}`)

// 3. Build, then push with short-lived credentials (deleted again afterwards)
if (!values['skip-image']) {
  const run = (cmd, args, input) => {
    const r = spawnSync(cmd, args, { input, stdio: [input ? 'pipe' : 'inherit', 'inherit', 'inherit'] })
    if (r.status !== 0) throw new Error(`${cmd} ${args[0]} failed`)
  }
  const image = `${host}/${project}/${values.app}:${tag}`
  run('docker', ['build', '--platform', 'linux/amd64', '--provenance=false', '--sbom=false', '-f', 'server/Dockerfile', '-t', image, '.'])
  const cred = (await api('POST', '/v3/container-registry/short-lived-credentials', { label: `${values.app}-setup` })).data
  try {
    // A fresh credential can be refused on the first push: retry login + push.
    for (let attempt = 1; ; attempt++) {
      try {
        run('docker', ['login', host, '--username', cred.username, '--password-stdin'], cred.secret)
        run('docker', ['push', image])
        break
      } catch (err) {
        if (attempt >= 4) throw err
        await sleep(5000 * attempt)
      }
    }
  } finally {
    await api('DELETE', `/v3/container-registry/short-lived-credentials/${cred.id}`, undefined, [404]).catch(() => {})
    spawnSync('docker', ['logout', host], { stdio: 'ignore' })
  }
}

// 4. App version for that image: port 7777 as WS with TLS Upgrade is what makes wss:// work (409 = it exists)
await api('POST', `/v1/app/${values.app}/version`, {
  name: tag, is_active: true, docker_repository: host, registry_profile: 'Edgegap',
  docker_image: `${project}/${values.app}`, docker_tag: tag,
  req_cpu: 256, req_memory: 512, req_video: 0, max_duration: 30, restart_policy: 'never',
  ports: [{ name: 'gameport', port: 7777, protocol: 'WS', to_check: true, tls_upgrade: true }],
}, [409])
console.log(`app version: ${tag}`)
if (values['no-deploy']) process.exit(0)

// 5. Deploy near this machine's public IP, wait for Ready, print the wss address
const { public_ip: ip } = (await api('GET', '/v1/ip')).data
const dep = (await api('POST', '/v1/deploy', { app_name: values.app, version_name: tag, ip_list: [ip] })).data
const id = dep.request_id
let st = {}
for (let i = 0; i < 90 && st.current_status !== 'Status.READY'; i++) {
  await sleep(4000)
  st = (await api('GET', `/v1/status/${id}`)).data
  if (st.error || /ERROR/.test(st.current_status ?? '')) throw new Error(`deployment failed: ${st.current_status} ${st.error ?? ''}`)
}
if (st.current_status !== 'Status.READY') throw new Error(`deployment ${id} not ready in time (stop it: node scripts/edgegap-setup.mjs --stop ${id})`)
const gp = st.ports?.gameport
console.log(`\nDeployment: ${id}`)
console.log(`Server (paste into the client): ${st.fqdn}:${gp.external}`)
console.log(`Open: https://edgegap.github.io/netcode-sample-threejs-rapier/?server=${st.fqdn}:${gp.external}`)
console.log(`Stop it: node scripts/edgegap-setup.mjs --stop ${id}`)
