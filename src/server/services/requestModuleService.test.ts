import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_REQUEST_MODULES, type RequestModuleSettings } from '@/lib/requestModules';

const prisma = {
  household: {
    findUnique: vi.fn(async (): Promise<{ requestModules: string | null } | null> => ({ requestModules: null })),
    update: vi.fn(async () => ({})),
  },
  user: {
    findMany: vi.fn(async () => [{ id: 'head' }]),
  },
};
vi.mock('@/server/db/prisma', () => ({ prisma }));
vi.mock('@/server/services/pushService', () => ({ pushSync: vi.fn() }));
vi.mock('@/server/services/serverAdminService', () => ({ isFeatureEnabled: vi.fn(async () => true) }));
vi.mock('@/server/services/pointsService', () => ({ getPointsSettings: vi.fn() }));

const { saveRequestModules } = await import('./requestModuleService');

const H = 'h1';
const FULL = { mode: 'closed' as const, message: 'Storage is full', until: '2026-12-10' };
const stored: RequestModuleSettings = {
  ...DEFAULT_REQUEST_MODULES,
  purchase: { ...DEFAULT_REQUEST_MODULES.purchase, enabled: true },
  pauses: { ...DEFAULT_REQUEST_MODULES.pauses, movie: FULL },
};
// As the settings schema hands it over: media is never decided by supervisors.
const media = { ...stored.media, bySupervisors: false as const };
/** What the last save wrote. */
const written = (): RequestModuleSettings =>
  JSON.parse((prisma.household.update.mock.calls.at(-1) as unknown as [{ data: { requestModules: string } }])[0].data.requestModules);

describe('saveRequestModules keeps what an older app does not send', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.household.findUnique.mockResolvedValue({ requestModules: JSON.stringify(stored) });
  });

  it('a save without pauses keeps the stored ones', async () => {
    const out = await saveRequestModules(H, { media, maintenance: stored.maintenance });
    expect(written().pauses.movie).toEqual(FULL);
    expect(out.pauses.movie).toEqual(FULL);
    // And the modules it didn't send, as before.
    expect(written().purchase.enabled).toBe(true);
  });

  it('a save with pauses replaces them, so opening one clears it', async () => {
    await saveRequestModules(H, {
      media,
      maintenance: stored.maintenance,
      pauses: { ...DEFAULT_REQUEST_MODULES.pauses, tv: { mode: 'warn', message: 'Slow', until: null } },
    });
    expect(written().pauses.movie).toBeNull();
    expect(written().pauses.tv).toEqual({ mode: 'warn', message: 'Slow', until: null });
  });
});
