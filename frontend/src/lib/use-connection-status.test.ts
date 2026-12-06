import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useConnectionStatus } from './use-connection-status';

describe('GitHub connection status', () => {
  it('distinguishes an unavailable status from a confirmed disconnect, and retries on focus', async () => {
    const read = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce({connected:true})
      .mockRejectedValueOnce(Error('offline'));
    const hook = renderHook(() => useConnectionStatus(read));
    await waitFor(() => expect(hook.result.current.error).toBe(true));
    expect(hook.result.current.value).toBeNull();
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(hook.result.current.value).toEqual({connected:true}));
    await act(async () => { await hook.result.current.refresh(); });
    expect(hook.result.current.value).toEqual({connected:true});
    expect(hook.result.current.error).toBe(true);
    hook.unmount();
  });
  it('an old status response cannot undo an explicit disconnect', async () => {
    let finish!: (value:boolean) => void;
    const read = () => new Promise<boolean>(resolve => { finish = resolve; });
    const hook = renderHook(() => useConnectionStatus(read));
    act(() => hook.result.current.set(false));
    await act(async () => finish(true));
    expect(hook.result.current.value).toBe(false);
    hook.unmount();
  });
});
