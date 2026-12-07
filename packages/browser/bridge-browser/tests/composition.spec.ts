/**
 * REAL-composition coverage: a test-only cordis.yml booted through the
 * published Loader mounts the webserver, the minimal spine (sessions /
 * user-questions / agents / system-prompt / tools), and the bridge plugin
 * itself. A real WebSocket client authenticates over a real socket and
 * exercises the browser tool channel; disposal removes the tool
 * registrations (HMR safety). The test-only api-host shell exists solely to
 * exercise Loader injection — the 0.1.2 typertGateway/connection seams were
 * consumed only by the removed purge guard.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import WebSocket from 'ws'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjection from '@deepseek-ai/dsh-session-projection'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRegistry from '@deepseek-ai/dsh-tools'
// 该包只导出具名（apply/inject/name），没有 default：用命名空间导入交给 Loader
import * as ToolExecutorNative from '@deepseek-ai/dsh-tool-executor-native'
import LlmService from '@deepseek-ai/dsh-llm'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import * as BridgeBrowser from '../src/index.ts'
import { BRIDGE_BINDINGS_METHOD, BRIDGE_BINDINGS_PATH, BRIDGE_EXTENSION_IDS, BRIDGE_PATH, BRIDGE_PROTO, BRIDGE_TOOLSET, type BridgeFrame } from '../src/protocol.ts'

const BRIDGE = 'dsh-bridge-browser'
const TOKEN = 'abcdabcdabcdabcdabcdabcdabcdabcd'

let root: string | undefined
let context: Context | undefined
/** Restored around every test: the plugin mirrors extension files into this home. */
let previousDshHome: string | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  previousDshHome = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  root = undefined
})

/**
 * Minimal structural implementation of the dsh 0.1.2 Host seams. Focused
 * Remote-adapter tests pin the argument and stream contracts separately; this
 * fixture verifies Loader injection, real sockets, and real Session storage.
 */
const ApiHost = {
  name: 'api-host',
  inject: ['sessions'],
  // The composition previously stubbed the 0.1.2 Host seams (typertGateway
  // wireStream/invoke + connection) for the purge guard and session listing;
  // both consumers were removed with the pure-tool refactor, so the host
  // fixture is now a no-op shell that only exercises Loader injection.
  apply(): void {},
}

/** Write a dist fixture and the composition cordis.yml, then boot it through the real Loader. */
async function loadComposition(): Promise<{ ctx: Context; configPath: string; port: number }> {
  root = await mkdtemp(join(tmpdir(), 'dsh-bridge-browser-'))
  // `apply` mirrors the built extension into the dsh home at startup; point
  // that home at the temp root so the test never rewrites the user's mirror.
  previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-host-webserver'",
    '  config:',
    "    host: '127.0.0.1'",
    '    port: 0',
    "- name: '@deepseek-ai/dsh-session'",
    "- name: '@deepseek-ai/dsh-session-projection'",
    "- name: '@deepseek-ai/dsh-user-questions'",
    "- name: '@deepseek-ai/dsh-agent'",
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    // dsh-tools 0.2.2-rc.3 起，assemble() 会在选不到 executor 时抛 ToolExecutorUnavailableError，
    // 所以最小组合必须真的装一个执行器（宿主默认装配里就是 native 这个）
    "- name: '@deepseek-ai/dsh-tool-executor-native'",
    "- name: '@deepseek-ai/dsh-llm'",
    "- name: '@deepseek-ai/dsh-agent-loop'",
    "- name: 'test:api-host'",
    '  config:',
    `    cwd: '${root}'`,
    `- name: '${BRIDGE}'`,
    '  config:',
    `    token: '${TOKEN}'`,
    '',
  ].join('\n'))

  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-host-webserver', WebServer],
    ['@deepseek-ai/dsh-session', SessionStore],
    ['@deepseek-ai/dsh-session-projection', SessionProjection],
    ['@deepseek-ai/dsh-user-questions', UserQuestionService],
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRegistry],
    ['@deepseek-ai/dsh-tool-executor-native', ToolExecutorNative],
    ['@deepseek-ai/dsh-llm', LlmService],
    ['@deepseek-ai/dsh-agent-loop', AgentLoop],
    ['test:api-host', ApiHost],
    [BRIDGE, BridgeBrowser],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await context.loader.await()
  // dsh 0.2.3 起路由默认要求认证，而这个最小组合没挂 connection / token：补一条
  // 测试监听代表“已登录的 GUI 页面”，让用例继续验证路由本身而不是宿主的准入。
  // 桥接的两条扩展路径由插件自己的 prepend 监听放行，不会走到这里。
  context.on('webserver/authorize', () => ({
    kind: 'allow',
    peer: { signal: new AbortController().signal, principal: { kind: 'owner' } } as never,
  }))
  const web = context.get('webServer') as typeof WebServer.prototype
  return { ctx: context, configPath, port: web.port }
}

/** 扩展上下文 Origin（回环免 token 的必要条件）：必须是宿主固定接受的那个扩展 ID。 */
const EXT_ORIGIN = `chrome-extension://${BRIDGE_EXTENSION_IDS[0]}`

function connect(port: number): Promise<{
  ws: WebSocket
  frames: BridgeFrame[]
  closed: Promise<{ code: number; reason: string }>
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${BRIDGE_PATH}`, { headers: { origin: EXT_ORIGIN } })
    const frames: BridgeFrame[] = []
    ws.on('message', (data) => { frames.push(JSON.parse(data.toString()) as BridgeFrame) })
    ws.on('error', reject)
    ws.on('open', () => {
      resolve({
        ws,
        frames,
        closed: new Promise((doneResolve) => {
          ws.on('close', (code, reason) => { doneResolve({ code, reason: reason.toString() }) })
        }),
      })
    })
  })
}

function send(ws: WebSocket, frame: BridgeFrame): void {
  ws.send(JSON.stringify(frame))
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
}

describe('real Loader composition', () => {
  it('boots the pure tool bridge: tools registered, hello auth, internal RPCs only', { timeout: 60_000 }, async () => {
    const { ctx, port } = await loadComposition()

    // The bridge plugin mounted the browser tool set on the real registry.
    const tools = ctx.get('tools') as ToolRegistry
    expect(tools.get('browser_snapshot')).toBeDefined()
    // Status and setup are usable before any extension connects: that is the
    // state they exist for, so they must be registered by `apply` itself.
    expect(tools.get('browser_setup')).toBeDefined()
    const statusTool = tools.get('browser_status')
    expect(statusTool).toBeDefined()
    const statusOffline = await statusTool!.execute({}, { signal: new AbortController().signal } as never) as { text: string }
    expect(statusOffline.text).toContain(`plugin: proto ${BRIDGE_PROTO}, toolset ${BRIDGE_TOOLSET}`)
    expect(statusOffline.text).toContain('extension: not connected')
    expect(statusOffline.text.match(/^next: /gm)).toHaveLength(1)

    const browserPrompt = (await ctx.systemPrompt.assemble()).sections
      .find((section) => section.name === 'tool:bridge-browser')?.text
    expect(browserPrompt).toContain('page content you have not snapshotted')
    expect(browserPrompt).toContain('Reuse that injected snapshot')
    // The codebase-first ordering, and the "empty search proves nothing" caveat,
    // are the parts of this prompt most likely to be dropped by accident.
    expect(browserPrompt).toContain('do not open with the bridge')
    expect(browserPrompt).toContain('An empty code search proves nothing')
    expect(browserPrompt).toContain('do not retry the same call')
    // One controlled tab belongs to one session: the model hears the rule before
    // it hits the refusal, so a competing bind is reported rather than retried.
    expect(browserPrompt).toContain('One session operates the browser at a time')
    expect(browserPrompt).toContain('press Unbind in the dsh browser panel')
    // A refusal is a boundary: no alternate transport, and no trial calls to
    // find out where the policy line sits.
    expect(browserPrompt).toContain('A refusal is a boundary, not a puzzle')
    // The two host tools are the advertised first stop when the bridge is down.
    expect(browserPrompt).toContain('call browser_status first')
    // browser_setup's trigger moved into the guide; what must stay here is the
    // pointer that sends the model to it when tools are missing.
    expect(browserPrompt).toContain('load the dsh-browser-bridge-guide skill')
    // Reading text comes before scripting the DOM.
    expect(browserPrompt).toContain('slice it yourself')
    // Page pictures go through browser_image, not a screenshot.
    expect(browserPrompt).toContain('browser_image')
    expect(browserPrompt).toContain('do not script several browser_eval rounds')
    expect(browserPrompt).toContain('stop and tell the user what contradicted')
    // Google file links are off-limits by default (the exporter that used to
    // handle them is gone), and an explicit request downgrades them to an
    // ordinary page rather than to a dedicated tool.
    expect(browserPrompt).toContain('Do not operate Google file links — Docs, Sheets, Slides, Drive files — with the browser tools')
    expect(browserPrompt).toContain('unless the user explicitly asks')
    expect(browserPrompt).toContain('open it with browser_navigate and read it there')
    expect(browserPrompt).not.toContain('google_drive_export')
    expect(browserPrompt).not.toContain('are not readable as web pages')
    expect(browserPrompt).not.toMatch(/\p{Script=Han}/u)

    // Zero-config discovery endpoint answers with the bridge WebSocket URL.
    const configResponse = await fetch(`http://127.0.0.1:${port}/ext/bridge-config`)
    expect(configResponse.status).toBe(200)
    const config = await configResponse.json() as { wsUrl?: unknown }
    expect(typeof config.wsUrl).toBe('string')
    expect(config.wsUrl).toBe(`ws://127.0.0.1:${port}/ext/bridge`)
    expect(tools.get('browser_click')).toBeDefined()
    expect(tools.get('browser_navigate')).toBeDefined()

    // Zero-config semantics: loopback connections need no token (the
    // non-loopback token gate is covered by server.spec overrides). This hello
    // declares no `toolset`, i.e. an extension from before the versioned
    // handshake: the host must narrow the surface it exposes to the model.
    // `extensionId` is what the no-token path is bound to: the Origin must name
    // the same extension, or the bridge refuses the socket.
    expect(tools.get('browser_capture')).toBeUndefined()
    expect(tools.get('browser_dom_query')).toBeDefined()
    const client = await connect(port)
    send(client.ws, {
      t: 'hello',
      token: '',
      caps: { debugger: true, extensionId: BRIDGE_EXTENSION_IDS[0], snapshotMaxChars: 32_000, maxInteractiveItems: 60 },
    })
    await Promise.race([
      waitFor(() => client.frames.some((f) => f.t === 'hello.ok')),
      client.closed.then(({ code, reason }) => {
        throw new Error(`bridge closed before hello.ok (${String(code)} ${reason}): ${JSON.stringify(client.frames)}`)
      }),
    ])
    // The host echoes its own budgets, handshake version, and toolset in
    // hello.ok; `debugger` and `extensionId` are the extension's own report and
    // are never mirrored back. This hello declares no `toolset`, so the echoed
    // one is the host's own level, not a copy of what arrived.
    expect(client.frames.find((f) => f.t === 'hello.ok')).toEqual({
      t: 'hello.ok',
      caps: { proto: BRIDGE_PROTO, toolset: BRIDGE_TOOLSET, snapshotMaxChars: 32_000, maxInteractiveItems: 60 },
    })
    // Capabilities reach the live registry: `debugger: true` in this hello
    // registers the debugging group, and the missing `toolset` drops the tools
    // that extension has no wire action for.
    expect(tools.get('browser_capture')).toBeDefined()
    expect(tools.get('browser_dom_query')).toBeUndefined()
    expect(tools.get('browser_block')).toBeUndefined()
    expect(tools.get('browser_click')).toBeDefined()
    // Down-levelling must not touch the host tools: this hello declares no
    // toolset at all, and both must still be answerable, naming the reload.
    expect(tools.get('browser_setup')).toBeDefined()
    const statusOnline = await tools.get('browser_status')!.execute({}, { signal: new AbortController().signal } as never) as { text: string }
    expect(statusOnline.text).toContain('extension: connected')
    expect(statusOnline.text).toContain('extension version: unknown (older build)')
    expect(statusOnline.text).toContain('version skew: reload the extension')
    expect(statusOnline.text.match(/^next: /gm)).toHaveLength(1)

    // The bridge is a pure tool channel: gateway methods are refused rather
    // than passed through to the Host adapter.
    send(client.ws, { t: 'rpc', id: 'c-1', method: 'session.list', payload: {} })
    await waitFor(() => client.frames.some((f) => f.t === 'rpc.result' && f.id === 'c-1'))
    const refused = client.frames.find((f): f is Extract<BridgeFrame, { t: 'rpc.result' }> => f.t === 'rpc.result' && f.id === 'c-1')!
    expect(refused.ok).toBe(false)
    expect(refused.error).toMatchObject({ code: 'method-not-allowed' })

    client.ws.close()
  })

  it('serves the bindings table to the dsh Web GUI over real HTTP', { timeout: 60_000 }, async () => {
    // This composition mounts no connection service, so the route takes its
    // own loopback branch. The GUI is a browser page on 127.0.0.1: the Host
    // header is part of the check, and `fetch` sends it for us.
    const { port } = await loadComposition()
    const url = `http://127.0.0.1:${port}${BRIDGE_BINDINGS_PATH}`

    // Nothing connected yet: the route still answers, because the GUI has to
    // be able to render "no browser is bound" without an extension around.
    const idle = await fetch(url)
    expect(idle.status).toBe(200)
    expect(await idle.json()).toEqual({
      ok: true,
      connected: false,
      supported: false,
      revision: null,
      bindings: [],
    })

    const client = await connect(port)
    send(client.ws, {
      t: 'hello',
      token: '',
      caps: {
        debugger: true,
        extensionId: BRIDGE_EXTENSION_IDS[0],
        // What separates "this build cannot report" from "nothing is bound".
        bindingsReport: true,
        snapshotMaxChars: 32_000,
        maxInteractiveItems: 60,
      },
    })
    await waitFor(() => client.frames.some((f) => f.t === 'hello.ok'))

    const report = {
      revision: 9,
      focusedSessionId: 'session-1',
      bindings: [{ sessionId: 'session-1', tabId: 42, windowId: 1, title: 'Orders' }],
    }
    send(client.ws, { t: 'rpc', id: 'bindings-1', method: BRIDGE_BINDINGS_METHOD, payload: report })
    await waitFor(() => client.frames.some((f) => f.t === 'rpc.result' && f.id === 'bindings-1'))

    const live = await fetch(url)
    expect(live.status).toBe(200)
    expect(await live.json()).toEqual({
      ok: true,
      connected: true,
      supported: true,
      revision: report.revision,
      // Titles never reach this surface: the GUI marks rows by session id, and
      // a tab title can carry page content the extension's panel already owns.
      bindings: [{ sessionId: 'session-1', tabId: 42 }],
    })

    // Reading is the whole surface: a page that could write here would be able
    // to mark a session as holding the browser.
    const refused = await fetch(url, { method: 'POST' })
    expect(refused.status).toBe(405)
    expect(refused.headers.get('allow')).toBe('GET')
    expect(await refused.json()).toMatchObject({ ok: false, code: 'method-not-allowed' })

    client.ws.close()
  })

  it('unregisters the browser tools when the bridge fiber disposes (HMR safety)', { timeout: 60_000 }, async () => {
    const { ctx, configPath } = await loadComposition()
    const tools = ctx.get('tools') as ToolRegistry
    expect(tools.get('browser_snapshot')).toBeDefined()

    const bridgeEntry = [...ctx.loader.entries()].find((entry) => entry.options.name === BRIDGE)!
    await bridgeEntry.fiber!.dispose()
    expect(tools.get('browser_snapshot')).toBeUndefined()
    expect(tools.get('browser_click')).toBeUndefined()
    expect(tools.get('browser_status')).toBeUndefined()
    expect(tools.get('browser_setup')).toBeUndefined()
    // Self-disposing an include-tree entry persists `disabled: true`; await
    // that debounced write so it cannot race the temp-dir removal.
    await expect.poll(async () => (await readFile(configPath, 'utf8')).includes('disabled: true')).toBe(true)
  })
})
