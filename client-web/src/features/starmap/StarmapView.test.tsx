import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StarmapView } from '@/features/starmap/StarmapView';
import { resetStarmapViewStore } from '@/features/starmap/store';
import { useSessionStore } from '@/stores/session';
import { jsonResponse } from '@/test/utils';

vi.mock('@/engine/PixiStage', () => ({
  PixiStage: () => <div data-testid="pixi-stage" />,
}));

vi.mock('@/features/starmap/use-starmap-notify', () => ({
  useStarmapNotify: () => undefined,
}));

function renderStarmap() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/galaxy']}>
        <StarmapView />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('StarmapView 空舰队提示与 ?freeze=1 确定性', () => {
  const originalUrl = window.location.href;

  beforeEach(() => {
    resetStarmapViewStore();
    useSessionStore.getState().setSession({
      serverUrl: 'http://localhost:5173',
      playerId: 'p1',
      playerKey: 'key_player_1',
    });
  });

  afterEach(() => {
    window.history.replaceState(null, '', originalUrl);
    vi.unstubAllGlobals();
  });

  it('服务端明确返回空舰队数组时显示空态 CTA', async () => {
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/world/galaxy')) {
        return Promise.resolve(jsonResponse({ galaxy_id: 'g1', name: 'Orion', discovered: true, systems: [] }));
      }
      if (url.endsWith('/world/fleets')) {
        return Promise.resolve(jsonResponse([]));
      }
      return Promise.resolve(jsonResponse({}));
    }));

    renderStarmap();
    expect(await screen.findByTestId('starmap-empty-fleets')).toBeVisible();
  });

  it('/world/fleets 返回 404 时不闪现空舰队 CTA，且 ?freeze=1 下停止后台轮询', async () => {
    window.history.replaceState(null, '', '/galaxy?freeze=1');
    let fleetCalls = 0;
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/world/galaxy')) {
        return Promise.resolve(jsonResponse({ galaxy_id: 'g1', name: 'Orion', discovered: true, systems: [] }));
      }
      if (url.endsWith('/world/fleets')) {
        fleetCalls += 1;
        return Promise.resolve(new Response(JSON.stringify({ error: 'not implemented' }), { status: 404 }));
      }
      return Promise.resolve(jsonResponse({}));
    }));

    renderStarmap();
    await waitFor(() => expect(fleetCalls).toBe(1));
    expect(screen.queryByTestId('starmap-empty-fleets')).toBeNull();
    // 确认不会在 ?freeze=1 下触发 2000ms 轮询（等待一小段确认无额外请求且 CTA 保持稳定）
    await new Promise((r) => setTimeout(r, 80));
    expect(fleetCalls).toBe(1);
    expect(screen.queryByTestId('starmap-empty-fleets')).toBeNull();
  });
});
