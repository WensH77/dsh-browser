import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { BridgeServer } from '../src/server.ts'
import { registerBrowserTools } from '../src/tools.ts'

function harness(services: Record<string, unknown> = {}) {
  const registered: { name: string; definition: Record<string, unknown> }[] = []
  const ctx = {
    tools: {
      register: vi.fn((definition: { name: string }) => {
        const entry = { name: definition.name, definition: definition as Record<string, unknown> }
        registered.push(entry)
        return () => {
          const at = registered.indexOf(entry)
          if (at !== -1) registered.splice(at, 1)
        }
      }),
    },
    get: (name: string) => services[name],
  } as unknown as Context
  const requestTool = vi.fn(async () => ({ text: 'ok' }))
  const bridge = {
    requestTool,
    clientDebugger: () => false,
    clientUiLanguage: () => undefined,
    clientReportsWaiting: () => false,
  } as unknown as BridgeServer
  return { ctx, bridge, requestTool, registered }
}

describe('multi-tab host tool surface', () => {
  it('exposes optional tab routing on page tools, and forwards it untouched', async () => {
    const { ctx, bridge, requestTool, registered } = harness()
    registerBrowserTools(ctx, bridge, { toolTimeoutMs: 1_000, snapshotMaxChars: 12_000, maxInteractiveItems: 60 })
    const exec = { signal: new AbortController().signal, agent: { id: 'session-a' } }
    const click = registered.find((entry) => entry.name === 'browser_click')!.definition
    const props = (click.parameters as { properties: Record<string, unknown> }).properties
    expect(props.tab).toBeDefined()
    expect(props.tab).toMatchObject({ type: 'number' })
    await (click.execute as (a: unknown, e: typeof exec) => Promise<unknown>)({ index: 2, tab: 42 }, exec)
    expect(requestTool).toHaveBeenCalledWith('browser_click', { index: 2, tab: 42 }, exec.signal, 1_000, 'session-a')

    requestTool.mockClear()
    const snapshot = registered.find((entry) => entry.name === 'browser_snapshot')!.definition
    await (snapshot.execute as (a: unknown, e: typeof exec) => Promise<unknown>)({ visual: false, tab: 7 }, exec)
    expect(requestTool).toHaveBeenCalledWith('browser_snapshot', { tab: 7, visual: false }, exec.signal, 1_000, 'session-a')
  })

  it('keeps additional=false/omitted as the normal replace bind, and forwards additional=true', async () => {
    const services = {
      userQuestions: { ask: vi.fn(async () => ({ answers: [{ id: 'bind-page', selected: ['7 — Orders'] }] })) },
    }
    const { ctx, bridge, requestTool, registered } = harness(services)
    requestTool.mockImplementation(async (name: string) => {
      if (name === 'browser_list_tabs') return { text: 'ID=7 | Orders | https://app.example/orders' }
      if (name === 'browser_bind_tab') return { text: 'Bound session to tab 7: Orders' }
      return { text: 'ok' }
    })
    registerBrowserTools(ctx, bridge, { toolTimeoutMs: 1_000, snapshotMaxChars: 12_000, maxInteractiveItems: 60 })
    const exec = { signal: new AbortController().signal, agent: { id: 'session-a' } }
    const bind = registered.find((entry) => entry.name === 'browser_bind_interactive')!.definition
    expect((bind.parameters as { properties: Record<string, unknown> }).properties.additional).toBeDefined()
    await (bind.execute as (a: unknown, e: typeof exec) => Promise<unknown>)({}, exec)
    expect(requestTool).toHaveBeenCalledWith('browser_bind_tab', { tabId: 7 }, exec.signal, 600_000, 'session-a')

    requestTool.mockClear()
    await (bind.execute as (a: unknown, e: typeof exec) => Promise<unknown>)({ additional: true }, exec)
    expect(requestTool).toHaveBeenCalledWith('browser_bind_tab', { tabId: 7, additional: true }, exec.signal, 600_000, 'session-a')
  })
})
