import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ANTIGRAVITY_LAUNCH_SPEC } from '../../../antigravity/antigravity-acp-launch-spec'
import { AGY_CONVERSATION_BACKEND } from '../../../antigravity/agy-conversation-backend'
import { CURSOR_LAUNCH_SPEC } from '../../../cursor/cursor-acp-launch-spec'
import {
  ACP_PROTOCOL_VERSION,
  type InitializeResponse,
  type SessionConfigOption
} from '../../generated/acp-protocol.generated'
import { acpLaunchInstructions } from '../../launch/acp-instructions'
import { AcpStructuredOptions } from '../../options/acp-structured-options'
import { setupAcpSession, type AcpSessionStartOptions } from '../../protocol/acp-session-setup'
import { AcpAgentError } from '../../transport/acp-errors'
import { initializeAcpStructuredSession } from './acp-structured-handshake'
import { FakeAcpChild } from '../../process/testing/acp-scripted-connection.test-fixture'
import { AcpScriptedAgent } from '../../process/testing/acp-scripted-agent.test-support'
import { AcpStructuredLane } from '../../journal/acp-structured-lane'
import type { AcpStructuredChild } from '../children/acp-structured-child'
import type { AcpStructuredSession } from '../acp-structured-session-contract'
import { AcpStructuredSessionAdapter } from '../acp-structured-session-adapter'
import { ACP_HANDLE_TRANSPORT } from '../acp-structured-agent-definitions'
import { applyAcpMessageOptions } from '../../turns/acp-message-execution-options'
import { AcpStructuredChildren } from '../children/acp-structured-child-lifecycle'
import { acpPoisonedSessionItemId } from './acp-session-reopen-failure'
import { reviseAgentSessionProviderResumePoint } from '../../../runtime/agent-session/ownership/agent-session-provider-handle-transition'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import {
  closeTestAgentSessionDatabase,
  openTestAgentSessionDatabase
} from '../../../runtime/agent-session/records/agent-session-record-store-test-harness'
import { AgentSessionJournal } from '../../../native-chat/agent-session-journal/journal-store'
import { savedItemRecorded } from '../../../native-chat/agent-session-journal/journal-provider-turn-saved'
import { createDeferredStructuredAgentSessionEventSink } from '../../../native-chat/agent-session-wire/journal-ingress/structured-agent-session-event-sink'
import { providerTimelineSink } from '../../../native-chat/agent-session-timeline/provider-timeline-plan'

const folders: string[] = []
afterEach(async () => {
  await Promise.all(folders.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function readRules(cwd: string): Promise<string[]> {
  const dir = join(cwd, '.cursor', 'rules')
  const names = await readdir(dir).catch(() => [])
  return Promise.all(names.map((name) => readFile(join(dir, name), 'utf8')))
}

/** Opens a Cursor chat against a stub agent that, like cursor-agent, reads the folder's rules when a
 *  session opens; the stub then exits, ending the start right after the open. */
async function openCursorChat(
  resumeSessionId: string | null,
  poisoned?: { has: (id: string) => boolean; clear: (id: string) => void }
) {
  const cwd = await mkdtemp(join(tmpdir(), 'orca-cursor-open-'))
  const dataDirectory = await mkdtemp(join(tmpdir(), 'orca-cursor-data-'))
  folders.push(cwd, dataDirectory)
  const instructions = await acpLaunchInstructions(CURSOR_LAUNCH_SPEC, dataDirectory, {
    sessionId: 'chat-1',
    text: 'Standing instructions for this chat',
    env: {},
    cwd
  })
  const opens: { method: 'session/new' | 'session/load'; rules: string[] }[] = []
  let exited = false
  const connection = {
    get exited() {
      return exited
    },
    closed: false,
    stderrTail: () => '',
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }),
    start: async (params: { sessionId?: string }, accept: (started: unknown) => void) => {
      opens.push({
        method: params.sessionId ? 'session/load' : 'session/new',
        rules: await readRules(cwd)
      })
      const started = {
        kind: params.sessionId ? 'loaded' : 'new',
        sessionId: 'cursor-session',
        response: {}
      }
      accept(started)
      exited = !poisoned
      return started
    }
  }
  const launch = {
    spec: CURSOR_LAUNCH_SPEC,
    cwd,
    env: {},
    ...instructions,
    resume: resumeSessionId
      ? { sessionId: resumeSessionId, key: 'k', mayBeUnsaved: async () => false, lossKeys: [] }
      : undefined
  }
  const lane = {
    dispose: () => {},
    apply: () => {},
    translator: { finishLoad: () => {}, contextModels: () => [] }
  }
  const input = {
    acquire: { identity: { sessionId: 'chat-1' }, fence: 1 },
    signal: new AbortController().signal,
    deps: { now: () => 42 },
    launch,
    connection,
    options: new AcpStructuredOptions(),
    prompts: { withdrawAll: () => {} },
    child: {
      ended: false,
      closeRequested: false,
      journalClosed: null,
      connection,
      spec: launch.spec
    },
    abandoned: () => false,
    lanes: { create: () => lane, clear: () => {}, finishLoad: () => null },
    onSettled: () => {},
    onSessionLost: () => {},
    poisoned
  }
  const started = initializeAcpStructuredSession(
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the start ends right after the open, so only the members above are read.
    input as unknown as Parameters<typeof initializeAcpStructuredSession>[0]
  )
  const opened = poisoned ? await started : null
  if (!poisoned) {
    await expect(started).rejects.toThrow('closed while starting')
  }
  return { opens, opened, rulesAfter: await readRules(cwd), dotCursor: await readdir(cwd) }
}

describe('a Cursor chat open', () => {
  it('places the standing instructions rule for a reopen and removes it afterwards', async () => {
    const { opens, rulesAfter, dotCursor } = await openCursorChat('cursor-session')
    expect(opens).toHaveLength(1)
    expect(opens[0].method).toBe('session/load')
    expect(opens[0].rules).toHaveLength(1)
    expect(opens[0].rules[0]).toContain('alwaysApply: true')
    expect(opens[0].rules[0]).toContain('Standing instructions for this chat')
    expect(rulesAfter).toEqual([])
    expect(dotCursor).toEqual([])
  })

  it('places it for a new session the same way', async () => {
    const { opens, rulesAfter, dotCursor } = await openCursorChat(null)
    expect(opens.map((open) => [open.method, open.rules.length])).toEqual([['session/new', 1]])
    expect(rulesAfter).toEqual([])
    expect(dotCursor).toEqual([])
  })

  it('replaces a poisoned saved session with session/new and clears its poisoned mark', async () => {
    const ids = new Set(['poisoned-sid'])
    const { opens, opened } = await openCursorChat('poisoned-sid', {
      has: (id) => ids.has(id),
      clear: (id) => void ids.delete(id)
    })
    expect(opens.map((open) => open.method)).toEqual(['session/new'])
    expect(ids.has('poisoned-sid')).toBe(false)
    expect(opened?.link).toMatchObject({
      origin: 'created',
      replaces: { key: 'k', reason: 'restore-failed', replacedAt: 42 }
    })
  })
})

async function openAntigravityChat(
  input: {
    poisoned?: boolean
    durablePoisoned?: boolean
    returnOldId?: boolean
    modelOffered?: boolean
    currentModelId?: string
    lossKeys?: readonly { key: string; reason: string }[]
    cursor?: string
  } = {}
) {
  const spec = ANTIGRAVITY_LAUNCH_SPEC
  const agent = new AcpScriptedAgent()
  const cwd = tmpdir()
  const nativeId = 'earlier-session'
  const savedModel = 'gemini-4-carbon'
  const available = input.modelOffered ? savedModel : 'gemini-4-neon-high'
  const providerSessionId = input.returnOldId ? nativeId : 'replacement-session'
  const availableModels = [{ modelId: available, name: available }]
  agent.on('initialize', (frame) =>
    agent.reply(frame, {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {} } }
    })
  )
  agent.on('session/resume', (frame) =>
    agent.reply(frame, {
      models: { currentModelId: input.currentModelId ?? savedModel, availableModels }
    })
  )
  agent.on('session/new', (frame) =>
    agent.reply(frame, {
      sessionId: providerSessionId,
      models: { currentModelId: available, availableModels }
    })
  )
  agent.on('session/prompt', (frame) =>
    agent.fail(frame, -32603, 'Internal error', {
      details: 'INVALID_ARGUMENT (code 400): Corrupted thought signature'
    })
  )
  const connection = new FakeAcpChild({ command: 'agy', args: [], cwd, env: {} }, {}, agent)
  const lost: Error[] = []
  const poison = new Set(input.poisoned ? [nativeId] : [])
  const child = { ended: false, closeRequested: false, journalClosed: null, connection, spec }
  const options = new AcpStructuredOptions()
  let lane: AcpStructuredLane | undefined
  const clear = () => {
    lane?.dispose()
    lane = undefined
  }
  const start = {
    acquire: { identity: { sessionId: 'chat-1' }, fence: 2, permissionMode: 'own' },
    signal: new AbortController().signal,
    deps: { now: () => 42 },
    launch: {
      spec,
      cwd,
      env: {},
      resume: {
        sessionId: nativeId,
        key: 'earlier-key',
        cursor: input.cursor ?? '{"v":1,"auth":"agy-login","model":"gemini-4-carbon"}',
        ...(input.durablePoisoned ? { poisoned: true } : {}),
        mayBeUnsaved: async () => false,
        lossKeys: input.lossKeys ?? []
      }
    },
    connection,
    options,
    prompts: { withdrawAll: () => {} },
    child,
    abandoned: () => false,
    lanes: {
      create: (id: string) =>
        (lane = new AcpStructuredLane({
          sessionId: 'chat-1',
          providerSessionId: id,
          agent: spec.agent,
          agentName: 'Antigravity',
          generation: 'generation-2',
          dialect: spec.dialect,
          sink: { tryAppendTransition: () => ({ accepted: true }) },
          logger: { warn: () => {}, error: () => {} },
          onFailed: () => {},
          onInputAccepted: () => {}
        })),
      clear,
      finishLoad: () => null
    },
    onSettled: () => {},
    onSessionLost: (error: Error) => lost.push(error),
    poisoned: { has: (id: string) => poison.has(id), clear: (id: string) => poison.delete(id) }
  }
  try {
    const opened = await initializeAcpStructuredSession(
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the unused launch and child fields are outside this in-memory handshake.
      start as unknown as Parameters<typeof initializeAcpStructuredSession>[0]
    )
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the successful handshake installs the turn handler on its child.
    const turns = (child as unknown as AcpStructuredChild).turns!
    turns.dispatch(
      { clientMessageId: 'send-1', requestedAt: 42, prompt: [{ type: 'text', text: 'Continue' }] },
      'cancel'
    )
    await turns.whenIdle()
    return {
      link: opened.link,
      frames: agent.frames,
      lost,
      options,
      acceptsRequests: turns.acceptsRequests
    }
  } finally {
    clear()
    agent.close()
  }
}

describe('an Antigravity chat open', () => {
  it('abandons a resume whose catalog lost the recorded model even when currentModelId is offered', async () => {
    const { link, frames } = await openAntigravityChat({
      cursor: '{"v":1,"auth":"agy-login","model":"gemini-4-carbon-medium"}',
      currentModelId: 'gemini-4-neon-high'
    })
    expect(frames.map(({ method }) => method)).toEqual([
      'initialize',
      'session/resume',
      'session/new',
      'session/prompt'
    ])
    expect(frames.at(-1)?.params).toMatchObject({ sessionId: 'replacement-session' })
    expect(link).toMatchObject({
      handle: {
        nativeId: 'replacement-session',
        resumeCursor: '{"v":1,"auth":"agy-login","model":"gemini-4-neon-high"}'
      },
      replaces: { key: 'earlier-key', reason: 'backend-changed' }
    })
  })

  it('persists poisoned provider session state across an AcpStructuredChildren restart', async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), 'orca-poisoned-restart-'))
    folders.push(stateDirectory)
    const sessionId = 'chat-poison-restart'
    const nativeId = 'earlier-session'
    const database = await openTestAgentSessionDatabase(stateDirectory)
    try {
      const journal = await AgentSessionJournal.open({
        database,
        identity: {
          sessionId,
          workspaceId: 'ws-1',
          hostId: 'local',
          agent: 'antigravity',
          providerHandle: { transport: 'acp', agent: 'antigravity', nativeId }
        }
      })
      try {
        const events = createDeferredStructuredAgentSessionEventSink({
          sessionId,
          logger: { warn: () => {}, error: () => {} }
        })
        events.bind({ journal, fence: 1, publish: () => {} })
        const lane = new AcpStructuredLane({
          sink: providerTimelineSink(events.sink)!,
          sessionId,
          providerSessionId: nativeId,
          agent: 'antigravity',
          agentName: 'Antigravity',
          generation: 'generation-1',
          dialect: ANTIGRAVITY_LAUNCH_SPEC.dialect,
          logger: { warn: () => {}, error: () => {} },
          onFailed: () => {},
          onInputAccepted: () => {}
        })
        const children = new AcpStructuredChildren(
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: connectionLost only reads spec and stopGraceMs from deps.
          { spec: ANTIGRAVITY_LAUNCH_SPEC, stopGraceMs: 10 } as unknown as ConstructorParameters<
            typeof AcpStructuredChildren
          >[0]
        )
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: connectionLost only reads these session fields.
        const session = {
          sessionId,
          fence: 1,
          acquisitionGeneration: 'generation-1',
          spec: ANTIGRAVITY_LAUNCH_SPEC,
          resumed: true,
          ended: false,
          closeRequested: false,
          journalClosed: null,
          failureClose: null,
          lane,
          prompts: { clear: () => {} },
          turns: { steerCancel: { clear: () => {} }, end: () => {}, heldSends: new Set<string>() },
          connection: { close: async () => true, stderrTail: () => '' },
          dispose: () => {}
        } as unknown as AcpStructuredSession
        children.sessions.set(sessionId, session)
        children.connectionLost(
          session,
          new AcpAgentError(-32603, 'INVALID_ARGUMENT (code 400): Corrupted thought signature')
        )
        await children.closeAll([])
        await events.drained()

        // Fresh AcpStructuredChildren simulates an Orca restart with empty in-memory poison map.
        const freshChildren = new AcpStructuredChildren(
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only the empty in-memory poison map is checked after restart.
          { spec: ANTIGRAVITY_LAUNCH_SPEC } as unknown as ConstructorParameters<
            typeof AcpStructuredChildren
          >[0]
        )
        expect(freshChildren.isPoisonedSession(nativeId)).toBe(false)
        const durablePoisoned = await savedItemRecorded(
          {
            hasProviderTurn: async () => true,
            hasRecordedItem: (_id, itemId) => journal.reads.hasRecordedItem(itemId)
          },
          sessionId,
          acpPoisonedSessionItemId('antigravity', sessionId, nativeId)
        )
        expect(durablePoisoned).toBe(true)

        const reopened = await openAntigravityChat({ durablePoisoned })
        expect(reopened.link?.replaces?.reason).toBe('poisoned')
        expect(reopened.frames.map(({ method }) => method)).toEqual([
          'initialize',
          'session/new',
          'session/prompt'
        ])
      } finally {
        await journal.close()
      }
    } finally {
      await closeTestAgentSessionDatabase(stateDirectory)
    }
  })

  it('retires a resumed corrupted conversation without retiring its fresh replacement on the same failure', async () => {
    const resumed = await openAntigravityChat({ modelOffered: true })
    expect(resumed.lost).toHaveLength(1)
    expect(ANTIGRAVITY_LAUNCH_SPEC.dialect.replacesPoisonedSession?.(resumed.lost[0]!)).toBe(true)
    const replaced = await openAntigravityChat({ poisoned: true })
    expect(replaced.link?.replaces?.reason).toBe('poisoned')
    expect(replaced.lost).toEqual([])
    expect(replaced.acceptsRequests).toBe(true)
    expect(replaced.frames.map(({ method }) => method)).toEqual([
      'initialize',
      'session/new',
      'session/prompt'
    ])
  })

  it('rejects a replacement that reuses the old native ID', async () => {
    await expect(openAntigravityChat({ returnOldId: true })).rejects.toThrow(
      'ACP agent reused the previous session ID'
    )
  })

  it('preserves replacedBackend across reopen so a stale unavailable model stays skipped', async () => {
    const { options } = await openAntigravityChat({
      currentModelId: 'gemini-4-neon-high',
      cursor: '{"v":1,"auth":"agy-login","model":"gemini-4-neon-high"}',
      lossKeys: [{ key: 'prior-key', reason: 'backend-changed' }]
    })
    expect(options.replacedBackend).toBe(true)
    const writes: string[] = []
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: option application reads only spec and options.
    const session = { spec: ANTIGRAVITY_LAUNCH_SPEC, options } as unknown as AcpStructuredSession
    await expect(
      applyAcpMessageOptions(
        session,
        { model: 'gemini-4-carbon' },
        async (k, v) => void writes.push(`${k}=${v}`),
        () => true
      )
    ).resolves.toBe(true)
    expect(writes).toEqual([])
  })

  it('synchronizes resumeCursor.model on mid-session model and effort switches so cold resume survives startup default retirement', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'orca-agy-model-sync-'))
    const dataDirectory = await mkdtemp(join(tmpdir(), 'orca-agy-model-sync-data-'))
    folders.push(cwd, dataDirectory)
    const sessionId = 'chat-model-sync'
    const nativeId = 'conv-model-sync-1'
    let activeFamily = 'gemini-4-carbon'
    let activeEffort = 'medium'
    const selectConfig = (): SessionConfigOption[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: activeFamily,
        options: [
          { value: 'gemini-4-carbon', name: 'Carbon' },
          { value: 'gemini-4-neon', name: 'Neon' }
        ]
      },
      {
        id: 'effort',
        name: 'Thinking level',
        category: 'thought_level',
        type: 'select',
        currentValue: activeEffort,
        options: [
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' }
        ]
      }
    ]
    const initialModels = [
      { modelId: 'gemini-4-carbon-medium', name: 'Carbon (Medium)' },
      { modelId: 'gemini-4-neon-medium', name: 'Neon (Medium)' },
      { modelId: 'gemini-4-neon-high', name: 'Neon (High)' }
    ]
    const agent = new AcpScriptedAgent()
    agent.on('initialize', (frame) =>
      agent.reply(frame, {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {} } }
      })
    )
    agent.on('session/new', (frame) =>
      agent.reply(frame, {
        sessionId: nativeId,
        models: { currentModelId: 'gemini-4-carbon-medium', availableModels: initialModels },
        configOptions: selectConfig()
      })
    )
    agent.on('session/set_config_option', (frame) => {
      const params =
        typeof frame.params === 'object' && frame.params !== null ? frame.params : undefined
      const configId =
        params && 'configId' in params && typeof params.configId === 'string' ? params.configId : ''
      const value =
        params && 'value' in params && typeof params.value === 'string' ? params.value : ''
      if (configId === 'model') {
        activeFamily = value
      } else if (configId === 'effort') {
        activeEffort = value
      }
      agent.reply(frame, { configOptions: selectConfig() })
    })

    let record: AgentSessionRecord | null = null
    const persistedCursors: string[] = []
    let notifyPersisted = () => {}
    const waitPersisted = (count: number) =>
      new Promise<void>((resolve) => {
        if (persistedCursors.length >= count) {
          resolve()
          return
        }
        const prev = notifyPersisted
        notifyPersisted = () => {
          prev()
          if (persistedCursors.length >= count) {
            resolve()
          }
        }
      })

    const adapter = new AcpStructuredSessionAdapter({
      spec: ANTIGRAVITY_LAUNCH_SPEC,
      dataDirectory,
      resolveLaunch: async () =>
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only these launch fields are read by acquire/open.
        ({
          spec: ANTIGRAVITY_LAUNCH_SPEC,
          command: 'agy',
          args: [],
          cwd,
          env: {},
          resume: null
        }) as unknown as Awaited<
          ReturnType<ConstructorParameters<typeof AcpStructuredSessionAdapter>[0]['resolveLaunch']>
        >,
      readLaunch: async () => {
        throw new Error('unused')
      },
      connect: (launch, handlers) => new FakeAcpChild(launch, handlers, agent),
      readProcessStartTime: async () => 1234,
      persistResumePoint: async ({ providerSessionId, resumeCursor, fence }) => {
        record = reviseAgentSessionProviderResumePoint({
          record: record!,
          fence,
          handle: {
            transport: ACP_HANDLE_TRANSPORT,
            agent: 'antigravity',
            nativeId: providerSessionId,
            resumeCursor
          },
          now: 100
        })
        persistedCursors.push(resumeCursor)
        notifyPersisted()
      },
      now: () => 42
    })
    try {
      const events = createDeferredStructuredAgentSessionEventSink({
        sessionId,
        logger: { warn: () => {}, error: () => {} }
      })
      const acquired = await adapter.acquire({
        identity: {
          sessionId,
          workspaceId: 'ws-1',
          hostId: 'local',
          agent: 'antigravity',
          providerHandle: null
        },
        fence: 1,
        spawnToken: 'tok-1',
        permissionMode: 'own',
        events: events.sink
      })
      const opened = await adapter.open({
        sessionId,
        fence: 1,
        acquisitionGeneration: acquired.acquisitionGeneration,
        signal: new AbortController().signal
      })
      const initialLink = opened.link!
      expect(initialLink.handle.resumeCursor).toBe(
        '{"v":1,"auth":"agy-login","model":"gemini-4-carbon-medium"}'
      )
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: reviseAgentSessionProviderResumePoint only reads lease, provider, providerHandleChain, and updatedAt.
      record = {
        sessionId,
        provider: 'antigravity',
        lease: { runtimeFence: 1, claimStatus: 'live' },
        providerHandleChain: [initialLink],
        updatedAt: 42
      } as unknown as AgentSessionRecord

      // 1. Switch family A -> B, then effort medium -> high; resumeCursor tracks resolved variant B.
      await adapter.setOption({ sessionId, fence: 1, key: 'model', value: 'gemini-4-neon' })
      await waitPersisted(1)
      expect(record.providerHandleChain).toHaveLength(1)
      expect(record.providerHandleChain[0]?.linkId).toBe(initialLink.linkId)
      expect(record.providerHandleChain[0]?.handle.resumeCursor).toBe(
        '{"v":1,"auth":"agy-login","model":"gemini-4-neon-medium"}'
      )

      await adapter.setOption({ sessionId, fence: 1, key: 'effort', value: 'high' })
      await waitPersisted(2)
      const updatedCursor = record.providerHandleChain[0]?.handle.resumeCursor
      expect(updatedCursor).toBe('{"v":1,"auth":"agy-login","model":"gemini-4-neon-high"}')

      // 2. Cold resume when catalog drops A (gemini-4-carbon-medium) but still offers B (gemini-4-neon-high).
      const resumeWithB = {
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Neon (High)' }]
        }
      }
      expect(AGY_CONVERSATION_BACKEND.movedAfterResume?.(updatedCursor, resumeWithB)).toBe(false)
      const resumed = await openAntigravityChat({
        cursor: updatedCursor,
        currentModelId: 'gemini-4-neon-high'
      })
      expect(resumed.frames.map(({ method }) => method)).toEqual([
        'initialize',
        'session/resume',
        'session/prompt'
      ])
      expect(resumed.link).toMatchObject({
        origin: 'resumed',
        handle: { nativeId: 'earlier-session', resumeCursor: updatedCursor }
      })
      expect(resumed.link?.replaces).toBeUndefined()

      // 3. Cold resume when catalog drops B still detects the move and replaces with backend-changed.
      const resumeWithoutB = {
        models: {
          currentModelId: 'gemini-5-nova-high',
          availableModels: [{ modelId: 'gemini-5-nova-high', name: 'Nova (High)' }]
        }
      }
      expect(AGY_CONVERSATION_BACKEND.movedAfterResume?.(updatedCursor, resumeWithoutB)).toBe(true)
      const replaced = await openAntigravityChat({
        cursor: updatedCursor,
        currentModelId: 'gemini-4-carbon',
        modelOffered: true
      })
      expect(replaced.frames.map(({ method }) => method)).toEqual([
        'initialize',
        'session/resume',
        'session/new',
        'session/prompt'
      ])
      expect(replaced.link?.replaces?.reason).toBe('backend-changed')
    } finally {
      await adapter.closeAll()
      agent.close()
    }
  })
})

describe('pre-session authenticate failure on reopen', () => {
  async function reopenAntigravityWithApiKey(options: {
    authMethods?: InitializeResponse['authMethods']
    kept?: boolean
    cursor?: string
    request: (method: string, params: unknown) => Promise<unknown>
  }) {
    const initialized: InitializeResponse = {
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      authMethods: options.authMethods ?? [
        { id: 'oauth-personal', name: 'Google' },
        { id: 'gemini-api-key', name: 'Gemini API key' }
      ]
    }
    const calls: string[] = []
    const warnings: unknown[] = []
    const connection = {
      exited: false,
      closed: false,
      ...(options.kept ? { kept: {} } : {}),
      stderrTail: () => '',
      initialize: async () => initialized,
      requestExtension: async () => {
        throw new AcpAgentError(-32601, 'Method not found')
      },
      start: async (
        startOptions: AcpSessionStartOptions,
        accept: (started: Awaited<ReturnType<typeof setupAcpSession>>) => void
      ) =>
        setupAcpSession(
          initialized,
          startOptions,
          async (method, params, schema, received) => {
            calls.push(method)
            const parsed = schema.parse(await options.request(method, params))
            received?.(parsed)
            return parsed
          },
          accept
        )
    }
    const launch = {
      spec: ANTIGRAVITY_LAUNCH_SPEC,
      cwd: tmpdir(),
      env: {},
      antigravityChatAuth: { method: 'gemini-api-key' as const },
      resume: {
        sessionId: 'saved-conv-1',
        key: 'k',
        ...(options.cursor ? { cursor: options.cursor } : {}),
        mayBeUnsaved: async () => false,
        lossKeys: []
      }
    }
    const lane = {
      dispose: () => {},
      apply: () => {},
      translator: { finishLoad: () => {}, contextModels: () => [] }
    }
    const input = {
      acquire: { identity: { sessionId: 'chat-1' }, fence: 1, permissionMode: 'own' as const },
      signal: new AbortController().signal,
      deps: {
        now: () => 42,
        logger: { warn: (...args: unknown[]) => warnings.push(args) }
      },
      launch,
      connection,
      options: new AcpStructuredOptions(),
      prompts: { withdrawAll: () => {} },
      child: {
        ended: false,
        closeRequested: false,
        journalClosed: null,
        connection,
        spec: launch.spec,
        permissionModes: launch.spec.permissionModeConfig?.values
      },
      abandoned: () => false,
      lanes: { create: () => lane, clear: () => {}, finishLoad: () => null },
      onSettled: () => {},
      onSessionLost: () => {}
    }
    const result = initializeAcpStructuredSession(
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only the handshake-read members are exercised here.
      input as unknown as Parameters<typeof initializeAcpStructuredSession>[0]
    )
    return { result, calls, warnings }
  }

  it('fails without triggering session/new takeover when pre-session authenticate rejects once', async () => {
    let authAttempts = 0
    const { result, calls, warnings } = await reopenAntigravityWithApiKey({
      request: async (method) => {
        if (method === 'authenticate') {
          authAttempts += 1
          if (authAttempts === 1) {
            throw new AcpAgentError(-32603, 'API key validation failed')
          }
          return {}
        }
        return { sessionId: 'replacement-conv' }
      }
    })
    await expect(result).rejects.toThrow('API key validation failed')
    expect(calls).toEqual(['authenticate'])
    expect(warnings).toEqual([])
  })

  it('fails without triggering session/new takeover when the required auth method is not advertised', async () => {
    const { result, calls, warnings } = await reopenAntigravityWithApiKey({
      authMethods: [{ id: 'oauth-personal', name: 'Google' }],
      request: async () => ({ sessionId: 'replacement-conv' })
    })
    await expect(result).rejects.toThrow('Antigravity does not support the selected account type')
    expect(calls).toEqual([])
    expect(warnings).toEqual([])
  })

  it('still replaces the saved session when pre-session authenticate succeeds and session/resume fails', async () => {
    const { result, calls } = await reopenAntigravityWithApiKey({
      request: async (method) => {
        if (method === 'authenticate') {
          return {}
        }
        if (method === 'session/resume') {
          throw new AcpAgentError(-32002, 'Conversation not found')
        }
        return { sessionId: 'replacement-conv' }
      }
    })
    const opened = await result
    expect(calls).toEqual(['authenticate', 'session/resume', 'authenticate', 'session/new'])
    expect(opened.link).toMatchObject({
      origin: 'created',
      handle: { nativeId: 'replacement-conv' },
      replaces: { key: 'k', reason: 'restore-failed', replacedAt: 42 }
    })
  })

  it('applies authMethodId on pre-upgrade kept chats without a cursor and suppresses it when a cursor exists', async () => {
    const preUpgrade = await reopenAntigravityWithApiKey({
      kept: true,
      request: async () => ({})
    })
    await preUpgrade.result
    expect(preUpgrade.calls).toEqual(['authenticate', 'session/resume'])

    const tracked = await reopenAntigravityWithApiKey({
      kept: true,
      cursor: '{"v":1,"auth":"agy-login"}',
      request: async () => ({})
    })
    await tracked.result
    expect(tracked.calls).toEqual(['session/resume'])
  })
})
