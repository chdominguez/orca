// @vitest-environment happy-dom
import { useSyncExternalStore } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Bot } from '../../../../shared/bot-types'
import type { BotGroup, BotGroupMessage, BotGroupTurn } from '../../../../shared/bots/bot-group'
import type { BotGroupTranscript } from '../../../../shared/bots/bot-group-transcript'
import type { NativeChatMessage } from '../../../../shared/native-chat/native-chat-types'
import type { BotGroupSession } from './BotGroupSessionReader'

const BOT: Bot = {
  id: 'bot-a',
  name: 'Alpha',
  hostId: 'local',
  folder: 'alpha',
  folderWorkspaceId: 'w-alpha',
  agent: 'claude',
  avatar: null,
  paused: false,
  permissionMode: 'ask',
  notifications: { needsPermission: true, taskComplete: true, couldNotFinish: true },
  members: [],
  slack: null,
  chatSessionId: 'home-a',
  linear: null,
  github: null,
  createdAt: 1,
  updatedAt: 1
}

const THREAD_SESSION_ID = 'bot-group-member-thread-a'
const MAIN_SESSION_ID = 'bot-group-member-main-a'

const GROUP: BotGroup = {
  id: 'group-1',
  name: 'Crew',
  hostId: 'local',
  revision: 1,
  createdAt: 1,
  folder: 'crew',
  folderWorkspaceId: 'w-crew',
  replyMode: { kind: 'mentions' },
  members: [{ botId: 'bot-a', sessionId: MAIN_SESSION_ID }],
  threads: [
    {
      id: 'thread-1',
      title: 'Release thread',
      createdAt: 2,
      members: [{ botId: 'bot-a', sessionId: THREAD_SESSION_ID }]
    }
  ]
}

const THREAD_MESSAGE: BotGroupMessage = {
  id: 'msg-1',
  groupId: 'group-1',
  threadId: 'thread-1',
  sequence: 1,
  author: { kind: 'owner' },
  text: 'Ship 1.4.285',
  createdAt: 10,
  turns: [
    {
      operationId: 'op-1',
      botId: 'bot-a',
      botName: 'Alpha',
      avatar: null,
      agent: 'claude',
      sessionId: THREAD_SESSION_ID
    }
  ]
}

const BOTS: readonly Bot[] = [BOT]
const GROUPS: readonly BotGroup[] = [GROUP]

const workingBySession = new Map<string, boolean>()
const sessionListeners = new Set<() => void>()

function subscribeSessionWorking(listener: () => void): () => void {
  sessionListeners.add(listener)
  return () => sessionListeners.delete(listener)
}

function setSessionWorking(sessionId: string, working: boolean): void {
  workingBySession.set(sessionId, working)
  for (const listener of sessionListeners) {
    listener()
  }
}

type ReadRequest = {
  method: string
  params: unknown
  resolve: (page: BotGroupTranscript) => void
}

let readRequests: ReadRequest[] = []

vi.mock('@/lib/bot-catalog', () => ({ useBots: () => BOTS }))
vi.mock('@/lib/bot-group-list', () => ({ useBotGroups: () => GROUPS }))
vi.mock('@/lib/bot-group-rpc', () => ({
  // Keep transcript reads pending until the test resolves them, matching an in-flight RPC.
  callBotGroupRpc: (_group: unknown, method: string, params: unknown) =>
    new Promise<BotGroupTranscript>((resolve) => {
      readRequests.push({ method, params, resolve })
    })
}))
vi.mock('../native-chat/session/structured/use-structured-agent-session', () => ({
  useStructuredAgentSession: ({ sessionId }: { sessionId: string }) => {
    const isWorking = useSyncExternalStore(
      subscribeSessionWorking,
      () => workingBySession.get(sessionId) ?? false
    )
    // Mirrors the real hook returning a fresh object literal on every render.
    return {
      journalItems: [],
      submissions: [],
      readCurrent: false,
      hasOlder: false,
      loadingOlder: false,
      loadOlder: async () => {},
      isWorking,
      prompts: [],
      optionSnapshot: [],
      optionSurface: {
        getSnapshot: () => [],
        subscribe: () => () => {},
        setOption: async () => ({ snapshot: [] }),
        invokeAction: async () => ({ snapshot: [] })
      },
      capturePresentation: () => () => true,
      queuedMessages: { holds: () => false },
      cancel: async () => {},
      respond: async () => {}
    }
  }
}))
vi.mock('../native-chat/composer/NativeChatComposer', () => ({
  NativeChatComposer: ({ paneKey, isWorking }: { paneKey: string; isWorking: boolean }) => (
    <div data-testid="group-composer" data-pane-key={paneKey} data-working={String(isWorking)} />
  )
}))
vi.mock('../native-chat/use-native-chat-surface', () => ({
  useNativeChatSurface: () => ({
    rootRef: { current: null },
    rootProps: {},
    appearance: {},
    find: { open: () => {}, onKeyDownCapture: () => {} },
    onLinkClick: undefined,
    requestLinkActions: () => {},
    linkActionRequest: null,
    closeLinkActions: () => {},
    menu: null,
    sessionHistory: 'workspace'
  })
}))
vi.mock('../native-chat/NativeChatSurface', () => ({
  NativeChatSurface: ({
    children,
    working,
    'data-bot-group': botGroup
  }: {
    children: React.ReactNode
    working: boolean
    'data-bot-group'?: string
  }) => (
    <div data-testid="group-surface" data-working={String(working)} data-bot-group={botGroup}>
      {children}
    </div>
  ),
  NativeChatSurfaceFindBar: () => null
}))
vi.mock('../native-chat/attachments/intake/NativeChatPaneFileDropSurface', () => ({
  NativeChatPaneFileDropSurface: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  )
}))
vi.mock('../native-chat/NativeChatTranscriptViewport', () => ({
  NativeChatTranscriptViewport: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  )
}))
vi.mock('../native-chat/messages/rows/NativeChatMessageRow', () => ({
  MessageRow: ({ message }: { message: NativeChatMessage }) => (
    <div data-testid="owner-message">
      {message.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')}
    </div>
  )
}))
vi.mock('./BotGroupTurn', () => ({
  BotGroupTurn: ({ turn, session }: { turn: BotGroupTurn; session?: BotGroupSession }) => (
    <div
      data-testid="group-turn"
      data-operation-id={turn.operationId}
      data-session-id={turn.sessionId}
      data-working={String(Boolean(session?.isWorking))}
    />
  )
}))
vi.mock('./BotGroupApprovalDock', () => ({ BotGroupApprovalDock: () => null }))
vi.mock('./BotGroupRemoteAsk', () => ({ BotGroupRemoteAsk: () => null }))
vi.mock('./BotGroupPeerRequestLine', () => ({ BotGroupPeerRequestLine: () => null }))
vi.mock('./BotGroupTranscriptOwner', () => ({
  BotGroupTranscriptOwner: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  useBotGroupFileContexts: () => new Map()
}))
vi.mock('./use-bot-group-composer-room', () => ({
  useBotGroupComposerRoom: () => ({ room: undefined, mentionNames: [], recipientId: null })
}))
vi.mock('./use-bot-group-composer-transport', () => ({
  useBotGroupComposerTransport: () => ({})
}))
vi.mock('./use-bot-transcript-follow', () => ({
  useBotTranscriptFollow: () => ({
    scrollRef: { current: null },
    contentRef: { current: null },
    scrollerProps: {},
    toolRunScroll: null,
    forwardedGesture: () => {},
    showJump: false,
    jumpToLatest: () => {},
    transcriptRef: { current: null },
    scrollMessageToTop: () => {}
  })
}))
vi.mock('./use-bot-group-room-read', () => ({ useBotGroupRoomRead: () => {} }))

import { BotGroupChat } from './BotGroupChat'

function failOnUpdateDepthError(): () => void {
  // React 19 dev logs #185 for passive effect loops instead of throwing; escalate so a regression fails fast.
  const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
    const message = args.join(' ')
    if (message.includes('Maximum update depth exceeded')) {
      throw new Error(message)
    }
  })
  return () => spy.mockRestore()
}

afterEach(() => {
  cleanup()
  readRequests = []
  workingBySession.clear()
  sessionListeners.clear()
})

describe('BotGroupChat', () => {
  it('mounts a group thread before transcript data loads, renders thread content, and propagates live session updates', async () => {
    const restoreConsole = failOnUpdateDepthError()
    try {
      render(<BotGroupChat roomId="thread-1" tabId="tab-thread-1" isVisible isFocusedGroup />)

      expect(screen.getByText('Loading group…')).toBeTruthy()
      expect(screen.getByTestId('group-surface').getAttribute('data-bot-group')).toBe('group-1')
      expect(screen.getByTestId('group-composer').getAttribute('data-pane-key')).toBe(
        'bot-group:thread-1'
      )
      expect(readRequests).toHaveLength(1)
      expect(readRequests[0]).toMatchObject({
        method: 'bots.groups.read',
        params: { groupId: 'group-1', threadId: 'thread-1', beforeSequence: undefined }
      })

      await act(async () => {
        readRequests[0]!.resolve({
          group: { ...GROUP, members: GROUP.threads![0]!.members },
          messages: [THREAD_MESSAGE],
          hasEarlier: false
        })
      })

      expect(screen.queryByText('Loading group…')).toBeNull()
      expect(screen.getByTestId('owner-message').textContent).toBe('Ship 1.4.285')
      expect(screen.getByTestId('group-turn').getAttribute('data-session-id')).toBe(
        THREAD_SESSION_ID
      )
      expect(screen.getByTestId('group-surface').getAttribute('data-working')).toBe('false')

      act(() => setSessionWorking(THREAD_SESSION_ID, true))
      expect(screen.getByTestId('group-surface').getAttribute('data-working')).toBe('true')
      expect(screen.getByTestId('group-composer').getAttribute('data-working')).toBe('true')
      expect(screen.getByTestId('group-turn').getAttribute('data-working')).toBe('true')

      // Updating the parent room's session must not affect this thread's working state.
      act(() => {
        setSessionWorking(THREAD_SESSION_ID, false)
        setSessionWorking(MAIN_SESSION_ID, true)
      })
      expect(screen.getByTestId('group-surface').getAttribute('data-working')).toBe('false')
      expect(screen.getByTestId('group-turn').getAttribute('data-working')).toBe('false')
    } finally {
      restoreConsole()
    }
  })

  it('stays stable while a group thread is mounted hidden and loads its thread content once revealed', async () => {
    const restoreConsole = failOnUpdateDepthError()
    try {
      const view = render(
        <BotGroupChat
          roomId="thread-1"
          tabId="tab-thread-1"
          isVisible={false}
          isFocusedGroup={false}
        />
      )

      expect(screen.getByText('Loading group…')).toBeTruthy()
      expect(readRequests).toHaveLength(0)

      act(() => setSessionWorking(THREAD_SESSION_ID, true))
      expect(screen.getByTestId('group-surface').getAttribute('data-working')).toBe('true')

      view.rerender(
        <BotGroupChat roomId="thread-1" tabId="tab-thread-1" isVisible isFocusedGroup />
      )
      expect(readRequests).toHaveLength(1)
      expect(readRequests[0]).toMatchObject({
        method: 'bots.groups.read',
        params: { groupId: 'group-1', threadId: 'thread-1', beforeSequence: undefined }
      })

      await act(async () => {
        readRequests[0]!.resolve({
          group: { ...GROUP, members: GROUP.threads![0]!.members },
          messages: [THREAD_MESSAGE],
          hasEarlier: false
        })
      })

      expect(screen.getByTestId('owner-message').textContent).toBe('Ship 1.4.285')
      expect(screen.getByTestId('group-turn').getAttribute('data-session-id')).toBe(
        THREAD_SESSION_ID
      )
      expect(screen.getByTestId('group-turn').getAttribute('data-working')).toBe('true')
    } finally {
      restoreConsole()
    }
  })
})
