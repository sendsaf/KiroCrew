/**
 * useEmbedStop — the failure and slot-switch branches the ChatEmbed render
 * tests do not reach. Each case is a way a Stop press could silently lie to
 * the user: a lost request that cleared the pending state (so the retry read
 * as a fresh soft press and the backend hard-killed the queue without
 * warning), a refusal that kept the optimistic `soft_pending`, or a reply for
 * the previous slot landing on the new one.
 */
import { describe, it, expect, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { useEmbedStop, type EmbedStopState } from '../app-sdk/useEmbedStop'

type Props = { slotKey: string; running: boolean; serverStopState?: EmbedStopState }

function setup(post: (path: string, body: unknown) => Promise<unknown>, initial: Props) {
  const onSettled = vi.fn()
  const api = { post: vi.fn(post) } as unknown as { post: <T>(p: string, b: unknown) => Promise<T> }
  const hook = renderHook((p: Props) => useEmbedStop({ api, onSettled, ...p }), { initialProps: initial })
  return { hook, api: api as unknown as { post: ReturnType<typeof vi.fn> }, onSettled }
}

describe('useEmbedStop', () => {
  it('keeps the pending state on a request that never got an answer', async () => {
    const { hook, onSettled } = setup(() => Promise.reject(new TypeError('Failed to fetch')), {
      slotKey: 's1', running: true,
    })
    act(() => hook.result.current.onStop())
    await waitFor(() => expect(onSettled).toHaveBeenCalled())
    // It may have armed the cancel, so the retry must be a deliberate force.
    expect(hook.result.current.stopState).toBe('soft_pending')
    expect(hook.result.current.stopError).not.toBe('')
  })

  it('clears the pending state on an HTTP error so the retry is a fresh soft press', async () => {
    const err = Object.assign(new Error('boom'), { status: 500 })
    const { hook, onSettled } = setup(() => Promise.reject(err), { slotKey: 's1', running: true })
    act(() => hook.result.current.onStop())
    await waitFor(() => expect(onSettled).toHaveBeenCalled())
    expect(hook.result.current.stopState).toBe('idle')
    expect(hook.result.current.stopError).toContain('boom')
  })

  it('drops a reply that arrives after the embed moved to another slot', async () => {
    let reject!: (e: unknown) => void
    const { hook, onSettled } = setup(
      () => new Promise((_, r) => { reject = r }),
      { slotKey: 's1', running: true },
    )
    act(() => hook.result.current.onStop())
    hook.rerender({ slotKey: 's2', running: true })
    await act(async () => { reject(Object.assign(new Error('late'), { status: 500 })) })
    await waitFor(() => expect(onSettled).toHaveBeenCalled())
    expect(hook.result.current.stopError).toBe('')
    expect(hook.result.current.stopState).toBe('idle')
  })

  it('drops a refusal that arrives after the embed moved to another slot', async () => {
    let resolve!: (v: unknown) => void
    const { hook, onSettled } = setup(
      () => new Promise((r) => { resolve = r }),
      { slotKey: 's1', running: true },
    )
    act(() => hook.result.current.onStop())
    hook.rerender({ slotKey: 's2', running: true })
    await act(async () => { resolve({ ok: false, error: 'late refusal' }) })
    await waitFor(() => expect(onSettled).toHaveBeenCalled())
    expect(hook.result.current.stopError).toBe('')
  })

  it('retires the optimistic phase when the turn ends or the server reports its own', async () => {
    const { hook } = setup(() => Promise.resolve({ ok: true }), { slotKey: 's1', running: true })
    act(() => hook.result.current.onStop())
    expect(hook.result.current.stopState).toBe('soft_pending')
    hook.rerender({ slotKey: 's1', running: true, serverStopState: 'killing' })
    expect(hook.result.current.stopState).toBe('killing')
    hook.rerender({ slotKey: 's1', running: false })
    expect(hook.result.current.stopState).toBe('idle')
  })

  it('encodes the slot key in the stop path', async () => {
    const { hook, api } = setup(() => Promise.resolve({ ok: true }), { slotKey: 'a/b c', running: true })
    act(() => hook.result.current.onStop())
    expect(api.post).toHaveBeenCalledWith('/api/chat/slots/a%2Fb%20c/stop', {})
  })
})
