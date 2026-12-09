'use strict'

// Gate test for the audit sync's schema check. It exercises the real test.php
// validator against throwaway provider dirs, so it stays deterministic, local,
// and free (no network — the reachability audit is not touched here).

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const enabledDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oembed-enabled-'))
const disabledDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oembed-disabled-'))

// audit.js reads these at require time.
process.env.OEMBED_ENABLED_DIR = enabledDir
process.env.OEMBED_DISABLED_DIR = disabledDir

const { revertRecoveredFailures, checkEndpoint, isOembedBody } = require('./audit.js')

// The gate shells out to `php test.php`; skip cleanly where php/yaml is absent
// so a dev box without the extension does not report a false failure. CI (build
// and audit workflows) sets up php+yaml, so the gate is always covered there.
const phpReady = (() => {
  const res = spawnSync('php', ['-r', 'exit(function_exists("yaml_parse_file") ? 0 : 1);'])
  return !res.error && res.status === 0
})()

const VALID = [
  '- provider_name: Good',
  '  provider_url: https://good.example',
  '  endpoints:',
  '    - schemes:',
  '        - https://good.example/*',
  '      url: https://good.example/oembed'
].join('\n') + '\n'

// Reachable in the wild, but the endpoint url carries a wildcard — exactly the
// slateapp case that broke the build in PR #901.
const WILDCARD_URL = [
  '- provider_name: Bad',
  '  provider_url: https://bad.example',
  '  endpoints:',
  '    - schemes:',
  '        - https://*.bad.example/work/*',
  '      url: https://*.bad.example/oembed'
].join('\n') + '\n'

function reset () {
  for (const dir of [enabledDir, disabledDir]) {
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f))
  }
}

function writeEnabled (name, body) {
  fs.writeFileSync(path.join(enabledDir, name), body)
}

test('reverts a recovered provider that fails the schema gate', { skip: !phpReady && 'php with yaml extension not available' }, () => {
  reset()
  writeEnabled('good.yml', VALID)
  writeEnabled('bad.yml', WILDCARD_URL)

  const reverted = revertRecoveredFailures(new Set(['good.yml', 'bad.yml']))

  assert.deepStrictEqual(reverted, ['bad.yml'])
  assert.ok(fs.existsSync(path.join(disabledDir, 'bad.yml')), 'invalid file moved back to disabled')
  assert.ok(!fs.existsSync(path.join(enabledDir, 'bad.yml')), 'invalid file no longer enabled')
  assert.ok(fs.existsSync(path.join(enabledDir, 'good.yml')), 'valid file stays enabled')
})

test('leaves valid recoveries untouched', { skip: !phpReady && 'php with yaml extension not available' }, () => {
  reset()
  writeEnabled('good.yml', VALID)

  const reverted = revertRecoveredFailures(new Set(['good.yml']))

  assert.deepStrictEqual(reverted, [])
  assert.ok(fs.existsSync(path.join(enabledDir, 'good.yml')))
})

test('throws when the failing file is not one it enabled', { skip: !phpReady && 'php with yaml extension not available' }, () => {
  reset()
  writeEnabled('good.yml', VALID)
  writeEnabled('preexisting.yml', WILDCARD_URL) // invalid, but not in the recovery set

  assert.throws(
    () => revertRecoveredFailures(new Set(['good.yml'])),
    /did not enable/
  )
  // Must not touch a file outside its own recovery set.
  assert.ok(fs.existsSync(path.join(enabledDir, 'preexisting.yml')))
})

// --- Endpoint verification classification (no network: global.fetch stubbed) ---
//
// The audit enables/keeps a provider only when an example returns a valid oEmbed
// document (`ok`), disables only on a DNS/connection death (`fail`), and leaves
// everything else — alive-but-unverified: WAF 403, stale example, parked 200 —
// as `inconclusive`, never moved. Regression guard for iamcal/oembed#904 (live
// providers like Vimeo were disabled for a soft-404 on a stale example) and its
// follow-up (dead services that still serve a 200 page must not read as OK).

const OEMBED_JSON = '{"version":"1.0","type":"video","html":"<iframe></iframe>"}'
const OEMBED_XML = '<?xml version="1.0"?><oembed><type>video</type><version>1.0</version></oembed>'
const realFetch = global.fetch

// Stub fetch with a body-aware Response so probe()'s res.text()/headers work.
function stubFetch (status, body = '', contentType = 'application/json') {
  global.fetch = async () => ({
    status,
    headers: { get: () => contentType },
    text: async () => body
  })
}

function stubFetchThrow (code) {
  global.fetch = async () => {
    const err = new Error(`stub network error ${code}`)
    err.cause = { code }
    throw err
  }
}

const EP = { url: 'https://p.example/oembed', example_urls: ['https://p.example/oembed?url=https://p.example/x'] }

test.afterEach(() => { global.fetch = realFetch })

// isOembedBody unit table.
for (const [label, status, body, ct, expected] of [
  ['valid JSON oembed', 200, OEMBED_JSON, 'application/json', true],
  ['valid XML oembed', 200, OEMBED_XML, 'text/xml', true],
  ['version-less oembed (Reddit-style)', 200, '{"type":"rich","html":"<blockquote></blockquote>","author_name":"x"}', 'application/json', true],
  ['photo oembed no version (GIPHY-style)', 200, '{"type":"photo","url":"https://x/g.gif","width":1,"height":1}', 'application/json', true],
  ['JSON error blob', 200, '{"error":"Recording not found"}', 'application/json', false],
  ['JSON result code', 200, '{"result":-1400,"msg":"does not exist"}', 'application/json', false],
  ['parked HTML page', 200, '<!DOCTYPE html><html><title>service ended</title>', 'text/html', false],
  ['oembed body but 404', 404, OEMBED_JSON, 'application/json', false]
]) {
  test(`isOembedBody: ${label} => ${expected}`, () => {
    assert.strictEqual(isOembedBody(status, ct, body), expected)
  })
}

test('an example returning valid oEmbed is ok (verified)', async () => {
  stubFetch(200, OEMBED_JSON)
  const res = await checkEndpoint(EP)
  assert.strictEqual(res.verdict, 'ok')
  assert.strictEqual(res.via, 'verified')
})

for (const [label, status, body, ct] of [
  ['200 parked HTML page', 200, '<!DOCTYPE html><html>gone</html>', 'text/html'],
  ['403 WAF challenge', 403, 'Just a moment...', 'text/html'],
  ['200 JSON error blob', 200, '{"error":"not found"}', 'application/json']
]) {
  test(`alive but ${label} is inconclusive (never disabled)`, async () => {
    stubFetch(status, body, ct)
    const res = await checkEndpoint(EP)
    assert.strictEqual(res.verdict, 'inconclusive')
    assert.strictEqual(res.via, 'unverified')
  })
}

const { Resolver } = require('dns').promises
const realResolve4 = Resolver.prototype.resolve4
const realResolve6 = Resolver.prototype.resolve6
let dnsQueries = []

function dnsAnswer (answer) {
  return async function (hostname) {
    dnsQueries.push(hostname)
    if (Array.isArray(answer)) return answer
    const err = new Error(`stub dns ${answer}`)
    err.code = answer
    throw err
  }
}

function stubDns (ipv4Answer, ipv6Answer) {
  Resolver.prototype.resolve4 = dnsAnswer(ipv4Answer)
  Resolver.prototype.resolve6 = dnsAnswer(ipv6Answer)
}

test.beforeEach(() => {
  dnsQueries = []
  stubDns('ESTUBNOTSET', 'ESTUBNOTSET')
})

test.afterEach(() => {
  Resolver.prototype.resolve4 = realResolve4
  Resolver.prototype.resolve6 = realResolve6
})

test('endpoint with ECONNREFUSED is fail (gone) without a DNS recheck', async () => {
  stubFetchThrow('ECONNREFUSED')
  const res = await checkEndpoint({ url: 'https://refused.example/oembed' })
  assert.strictEqual(res.verdict, 'fail')
  assert.strictEqual(res.code, 'ECONNREFUSED')
  assert.deepStrictEqual(dnsQueries, [])
})

for (const [label, fetchCode, ipv4Answer, ipv6Answer, verdict] of [
  ['the name does not exist (NXDOMAIN)', 'ENOTFOUND', 'ENOTFOUND', 'ENOTFOUND', 'fail'],
  ['the name exists without any address record', 'ENOTFOUND', 'ENODATA', 'ENODATA', 'fail'],
  ['a failed lookup (EAI_AGAIN) rechecks as NXDOMAIN', 'EAI_AGAIN', 'ENOTFOUND', 'ENOTFOUND', 'fail'],
  ['SERVFAIL reported as ENOTFOUND (macOS getaddrinfo)', 'ENOTFOUND', 'ESERVFAIL', 'ESERVFAIL', 'inconclusive'],
  ['SERVFAIL reported as EAI_AGAIN (glibc)', 'EAI_AGAIN', 'ESERVFAIL', 'ESERVFAIL', 'inconclusive'],
  ['the resolver times out', 'EAI_AGAIN', 'ETIMEOUT', 'ETIMEOUT', 'inconclusive'],
  ['the name resolves again on recheck', 'EAI_AGAIN', ['192.0.2.1'], 'ENODATA', 'inconclusive'],
  ['the name has only an IPv6 address', 'ENOTFOUND', 'ENODATA', ['2001:db8::1'], 'inconclusive'],
  ['IPv4 says NXDOMAIN but IPv6 fails to resolve', 'ENOTFOUND', 'ENOTFOUND', 'ESERVFAIL', 'inconclusive']
]) {
  test(`DNS error ${fetchCode} when ${label} is ${verdict}`, async () => {
    stubFetchThrow(fetchCode)
    stubDns(ipv4Answer, ipv6Answer)
    const res = await checkEndpoint({ url: 'https://dns.example/oembed.{format}' })
    assert.strictEqual(res.verdict, verdict)
    assert.strictEqual(res.code, fetchCode)
    assert.deepStrictEqual(dnsQueries.sort(), ['dns.example', 'dns.example'])
  })
}

for (const code of ['CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UND_ERR_CONNECT_TIMEOUT']) {
  test(`endpoint with ${code} is inconclusive (never disabled)`, async () => {
    stubFetchThrow(code)
    const res = await checkEndpoint({ url: 'https://weird.example/oembed' })
    assert.strictEqual(res.verdict, 'inconclusive')
    assert.deepStrictEqual(dnsQueries, [])
  })
}

test('a transient throw is retried once before giving up', async () => {
  let calls = 0
  global.fetch = async () => {
    calls++
    if (calls === 1) {
      const err = new Error('transient')
      err.cause = { code: 'ECONNRESET' }
      throw err
    }
    return { status: 200, headers: { get: () => 'application/json' }, text: async () => OEMBED_JSON }
  }
  const res = await checkEndpoint({ url: 'https://flaky.example/oembed', example_urls: ['https://flaky.example/oembed?url=https://flaky.example/x'] })
  assert.strictEqual(res.verdict, 'ok')
  assert.strictEqual(calls, 2)
})

test.after(() => {
  fs.rmSync(enabledDir, { recursive: true, force: true })
  fs.rmSync(disabledDir, { recursive: true, force: true })
})
