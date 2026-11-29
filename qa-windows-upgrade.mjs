import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.equal(process.platform, 'win32')
const mode = process.argv[2]
assert.ok(['nsis', 'msi'].includes(mode))
const feed = process.env.DECKMARK_QA_0231_WINDOWS_STAGED_FEED
const msiUrl = process.env.DECKMARK_QA_0231_WINDOWS_STAGED_MSI
assert.ok(feed && msiUrl, 'private staged URLs were supplied')
const expected = JSON.parse(readFileSync(new URL('./expected-qa.json', import.meta.url), 'utf8'))
const oldName = mode === 'nsis' ? 'Deckmark_0.23.0_x64-setup.exe' : 'Deckmark_0.23.0_x64_en-US.msi'
const root = join(process.env.APPDATA, 'app.eznotes.desktop')
const port = 9339
const digest = data => createHash('sha256').update(data).digest('hex')

function sanitize(message) {
  return String(message).replace(/https?:\/\/\S+/g, '<url>').slice(0, 450)
}
async function download(url) {
  const reply = await fetch(url, { signal: AbortSignal.timeout(60_000) }).catch(() => null)
  if (!reply?.ok) throw Error('Installer or manifest download failed: ' + (reply?.status ?? 'network error'))
  return Buffer.from(await reply.arrayBuffer())
}
async function downloadInstaller(url, name, sha) {
  const bytes = await download(url)
  assert.equal(digest(bytes), sha, 'installer matches the expected artifact')
  const path = join(process.env.RUNNER_TEMP, name)
  writeFileSync(path, bytes)
  return path
}
function install(path, mode) {
  const file = mode === 'nsis' ? path : 'msiexec.exe'
  const args = mode === 'nsis' ? ['/S'] : ['/i', path, '/qn', '/norestart']
  execFileSync(file, args, { timeout: 120_000, windowsHide: true, stdio: 'ignore' })
}
function installed() {
  for (const base of [process.env.LOCALAPPDATA, process.env.ProgramFiles, join(process.env.LOCALAPPDATA, 'Programs')]) {
    for (const name of ['eznotes.exe', 'Deckmark.exe']) {
      const path = join(base, 'Deckmark', name)
      if (existsSync(path)) return path
    }
  }
  throw Error('installed Deckmark executable not found')
}
function fileVersion(exe) {
  return execFileSync('pwsh', ['-NoProfile', '-Command', '(Get-Item -LiteralPath $env:DECKMARK_QA_BINARY).VersionInfo.ProductVersion'],
    { env: { ...process.env, DECKMARK_QA_BINARY: exe }, encoding: 'utf8', windowsHide: true, timeout: 12_000 }).trim()
}
function launch(exe) {
  const app = spawn(exe, [], { cwd: dirname(exe), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: {
    ...process.env, EZNOTES_UPDATE_URL: feed, EZNOTES_NO_UPDATE_CHECK: '1', EZNOTES_NO_KEYRING: '1',
    WEBVIEW2_USER_DATA_FOLDER: join(process.env.RUNNER_TEMP, 'deckmark-upgrade-webview'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port + ' --disable-gpu',
  } })
  app.on('error', error => console.log('Deckmark launch: ' + sanitize(error.message)))
  app.on('exit', code => console.log('Deckmark process exit: ' + code))
  for (const output of [app.stdout, app.stderr]) output.on('data', data => console.log(sanitize(data)))
  return app
}
function diagnostics() {
  const command = "$ErrorActionPreference='SilentlyContinue'; \"Runner session: $((Get-Process -Id $PID).SessionId)\"; Get-Process eznotes,Deckmark,msedgewebview2 | Select-Object ProcessName,Id,SessionId,Path | Format-Table -AutoSize; Get-ChildItem -LiteralPath 'C:/Program Files (x86)/Microsoft/EdgeWebView/Application' -Directory | Select-Object -ExpandProperty Name"
  try { console.log(execFileSync('pwsh', ['-NoProfile', '-Command', command], { encoding: 'utf8', windowsHide: true })) } catch {}
}
async function page(expr) {
  let response
  for (const host of ['127.0.0.1', '[::1]']) {
    response = await fetch('http://' + host + ':' + port + '/json/list', { signal: AbortSignal.timeout(1500) }).catch(() => null)
    if (response?.ok) break
  }
  if (!response?.ok) throw Error('WebView debugging port closed')
  const target = (await response.json()).find(entry => entry.type === 'page')
  if (!target) throw Error('WebView page is not ready')
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(Error('WebView command timed out')), 10_000)
    function finish(error, value) {
      clearTimeout(timer)
      socket.close()
      if (error) reject(error)
      else resolve(value)
    }
    socket.addEventListener('open', () => socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
      expression: expr, awaitPromise: true, returnByValue: true,
    } })), { once: true })
    socket.addEventListener('error', () => finish(Error('WebView connection failed')), { once: true })
    socket.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data)
      if (msg.id !== 1) return
      const error = msg.result?.exceptionDetails
      if (msg.error || error) finish(Error(sanitize(error?.exception?.description ?? error?.text ?? msg.error?.message)))
      else finish(null, msg.result?.result?.value)
    })
  })
}
const invoke = (name, args) => page('window.__TAURI_INTERNALS__.invoke(' + JSON.stringify(name) + ', ' + (args ?? '{}') + ')')

async function until(label, read, accept, seconds = 60) {
  const deadline = Date.now() + seconds * 1000
  let last
  while (Date.now() < deadline) {
    try { last = await read(); if (accept(last)) return last }
    catch (error) { last = sanitize(error.message) }
    await sleep(500)
  }
  throw Error(label + ': ' + sanitize(last))
}
async function ready(version) {
  await until('Deckmark UI did not start', () => page("document.querySelector('.library') ? window.__TAURI_INTERNALS__.invoke('plugin:app|version') : null"), value => value === version)
  assert.equal(await invoke('plugin:app|identifier'), 'app.eznotes.desktop')
}

function fixturePdf() {
  const stream = 'BT /F1 18 Tf 34 135 Td (Deckmark release QA) Tj ET\n'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
    ...[1, 2].map(() => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
  ]
  let file = '%PDF-1.4\n'
  let xref = '0000000000 65535 f \n'
  for (const [i, object] of objects.entries()) {
    xref += String(file.length).padStart(10, '0') + ' 00000 n \n'
    file += (i + 1) + ' 0 obj\n' + object + '\nendobj\n'
  }
  return Buffer.from(file + 'xref\n0 7\n' + xref + 'trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n' + file.length + '\n%%EOF\n')
}

async function seed(pdf) {
  const id = await page('(async () => {' +
    'const invoke = window.__TAURI_INTERNALS__.invoke;' +
    'const bytes=Uint8Array.from(atob(' + JSON.stringify(pdf.toString('base64')) + '), c=>c.charCodeAt(0));' +
    "const {id}=await invoke('create_lecture',bytes,{headers:{'x-title':'Upgrade QA','x-file-name':'qa.pdf'}});" +
    "await invoke('set_page_count',{id,pageCount:2});" +
    "await invoke('add_page_note',{id,page:2,text:'Upgrade QA note'});" +
    "await invoke('save_ink',{id,json:JSON.stringify({2:[{id:'qa-stroke',tool:'pen',color:'#234567',width:.002,points:[.1,.1,.2,.2]}]})});" +
    "await invoke('add_page_view',{id,page:2,atMs:1234}); return id;})()")
  assert.match(id, /^[0-9a-f-]{36}$/)
  assert.equal(digest(readFileSync(join(root, 'lectures', id, 'deck.pdf'))), digest(pdf))
  return id
}

try {
  assert.equal(existsSync(root), false, 'fresh runner starts with an empty normal Deckmark profile')
  const oldPath = await downloadInstaller('https://github.com/NoGod3524/deckmark-releases/releases/download/v0.23.0/' + oldName, oldName,
    mode === 'nsis' ? '777e66f281f7e7e0422dc647e03cba49fbaac1108d8c73addd1d35b4457933b9' : 'dc3993e5a63d5f5674048131127b755887546177d31235db28230eec75ab7233')
  install(oldPath, mode)
  const exe = installed()
  assert.match(fileVersion(exe), /^0\.23\.0(?:\.0)?$/)
  console.log('PASS 0.23.0 installer laid down ' + exe)
  diagnostics()
  const old = launch(exe)
  await ready('0.23.0')
  const pdf = fixturePdf()
  const id = await seed(pdf)
  console.log('PASS public 0.23.0 installer and fixture in the normal Deckmark profile')
  if (mode === 'nsis') {
    const manifest = JSON.parse(await download(feed))
    assert.equal(manifest.version, expected.version)
    const payload = manifest.platforms['windows-x86_64']
    assert.equal(digest(await download(payload.url)), expected.nsis)
    const available = await invoke('check_update', '{automatic:false}')
    assert.equal(available?.version, expected.version)
    await page("window.__TAURI_INTERNALS__.invoke('install_update').catch(err=>window.qaUpgradeError=String(err)); true")
    await until('signed in-app installer did not replace 0.23.0', async () => {
      const updateError = await page('window.qaUpgradeError').catch(() => null)
      if (updateError) return sanitize(updateError)
      return fileVersion(exe)
    }, value => /^0\.23\.1(?:\.0)?$/.test(value), 100)
    console.log('PASS 0.23.0 accepted the signature and replaced the installed exe through the updater')
  } else {
    const candidate = await downloadInstaller(msiUrl, 'Deckmark_0.23.1_x64_en-US.msi', expected.msi)
    old.kill()
    await until('old app stopped', () => old.exitCode !== null || old.signalCode !== null, Boolean, 15)
    install(candidate, 'msi')
    assert.match(fileVersion(exe), /^0\.23\.1(?:\.0)?$/)
    console.log('PASS MSI upgraded the existing install in place')
  }
  const runningVersion = await invoke('plugin:app|version').catch(() => null)
  if (runningVersion !== expected.version) launch(exe)
  await ready(expected.version)
  assert.equal(digest(readFileSync(join(root, 'lectures', id, 'deck.pdf'))), digest(pdf))
  const saved = await page('(async () => {' +
    'const call=window.__TAURI_INTERNALS__.invoke, id=' + JSON.stringify(id) + ';' +
    "const course=(await call('list_lectures')).find(item=>item.id===id);" +
    "const notes=(await call('list_notes',{id})).value;" +
    "const ink=JSON.parse(await call('get_ink',{id}));" +
    "const views=await call('get_page_views',{id});" +
    "const pdf=await call('pdf_open_lecture',{id});" +
    "try {const text=await call('pdf_text',{id:pdf.id,page:2,requestId:1});" +
    "const pixels=await call('pdf_render',{id:pdf.id,page:2,scale:1,requestId:2});" +
    "return {course,notes,ink,views,pages:pdf.pages.length,text:text.text,pixelBytes:pixels.byteLength,configured:(await call('account_view')).configured};" +
    "} finally {await call('pdf_close',{id:pdf.id});}})()")
  assert.equal(saved.course.title, 'Upgrade QA')
  assert.equal(saved.course.deck.pageCount, 2)
  assert.ok(saved.notes.some(note => note.page === 2 && note.blocks.some(block => block.text === 'Upgrade QA note')))
  assert.equal(saved.ink['2'][0].id, 'qa-stroke')
  assert.ok(saved.views.some(view => view.page === 2 && view.atMs === 1234))
  assert.equal(saved.pages, 2)
  assert.match(saved.text, /Deckmark release QA/)
  assert.equal(saved.pixelBytes, 8 + 320 * 200 * 4)
  assert.equal(saved.configured, true, 'public stable client includes account service configuration')
  console.log('PASS 0.23.1 reopened the same library and preserved PDF bytes, notes, ink, and page history')
  console.log('PASS EXReader text/raster and stable account configuration')
  process.exit(0)
} catch (error) {
  console.error(sanitize(error.message))
  diagnostics()
  process.exit(1)
}
