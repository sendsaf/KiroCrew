/**
 * ChatEmbed's failing poll on a page already shown: a short outage stays
 * silent, a long one flags the page as stale (no longer "running") with a
 * retry, and the failing poll backs off instead of hitting the endpoint every
 * second forever.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent } from '@testing-library/react'
import React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const mockGet = vi.fn()

vi.mock('../app-sdk/index', () => ({
  useAppApi: () => ({ get: mockGet, post: vi.fn().mockResolvedValue({}) }),
}))

vi.mock('../app-sdk/ChatMessageList', () => ({
  default: ({ running }: { running: boolean }) => (
    <div data-testid="chat-message-list" data-running={String(running)} />
  ),
}))

import ChatEmbed, { EMBED_STALL_MS, EMBED_STALL_POLL_MAX_MS, embedPollInterval } from '../app-sdk/ChatEmbed'

const RUNNING_PAGE = {
  messages: [{ role: 'user', content: 'hi', ts: 1 }],
  running: true,
  title: 'Demo',
  has_more: false,
}

let queryClient: QueryClient

async function mount() {
  await act(async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <ChatEmbed slotKey="slot-1" />
      </QueryClientProvider>,
    )
  })
  await act(async () => { await vi.advanceTimersByTimeAsync(100) })
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-13T12:00:00Z'))
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => {
  queryClient.clear()
  vi.useRealTimers()
})

describe('ChatEmbed stalled poll', () => {
  it('keeps a single failed poll silent', async () => {
    mockGet.mockResolvedValueOnce(RUNNING_PAGE).mockRejectedValueOnce(new Error('blip')).mockResolvedValue(RUNNING_PAGE)
    await mount()
    await advance(1000)
    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('chat-embed-stalled')).toBeNull()
    expect(screen.getByText('streaming')).toBeInTheDocument()
  })

  it('flags a page whose poll keeps failing as stale, not running', async () => {
    mockGet.mockResolvedValueOnce(RUNNING_PAGE).mockRejectedValue(new Error('gateway down'))
    await mount()
    expect(screen.getByText('streaming')).toBeInTheDocument()
    await advance(EMBED_STALL_MS + 2000)
    expect(screen.getByTestId('chat-embed-stalled')).toBeInTheDocument()
    expect(screen.queryByText('streaming')).toBeNull()
    expect(screen.getByTestId('chat-message-list').dataset.running).toBe('false')
  })

  it('backs the failing poll off instead of polling every second', async () => {
    mockGet.mockResolvedValueOnce(RUNNING_PAGE).mockRejectedValue(new Error('gateway down'))
    await mount()
    await advance(60_000)
    // At the 1s running cadence a minute of outage would be ~60 reads.
    expect(mockGet.mock.calls.length).toBeLessThan(20)
  })

  it('clears the notice when Retry succeeds', async () => {
    mockGet.mockResolvedValueOnce(RUNNING_PAGE).mockRejectedValue(new Error('gateway down'))
    await mount()
    await advance(EMBED_STALL_MS + 2000)
    expect(screen.getByTestId('chat-embed-stalled')).toBeInTheDocument()
    mockGet.mockResolvedValue({ ...RUNNING_PAGE, running: false })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })) })
    await advance(100)
    expect(screen.queryByTestId('chat-embed-stalled')).toBeNull()
  })
})

describe('embedPollInterval', () => {
  const ok = (running: boolean) => ({ status: 'success', data: { running }, dataUpdatedAt: 0, errorUpdatedAt: 0 })

  it('uses the running and idle cadence while healthy', () => {
    expect(embedPollInterval(ok(true))).toBe(1000)
    expect(embedPollInterval(ok(false))).toBe(5000)
  })

  it('keeps the cadence until the stall, then waits as long as the outage, up to the ceiling', () => {
    const failing = (outage: number) => ({ status: 'error', data: { running: true }, dataUpdatedAt: 1000, errorUpdatedAt: 1000 + outage })
    expect(embedPollInterval(failing(500))).toBe(1000)
    expect(embedPollInterval(failing(EMBED_STALL_MS - 1))).toBe(1000)
    expect(embedPollInterval(failing(12_000))).toBe(12_000)
    expect(embedPollInterval(failing(600_000))).toBe(EMBED_STALL_POLL_MAX_MS)
  })
})
