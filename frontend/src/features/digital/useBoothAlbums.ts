import { useCallback, useEffect, useState } from 'react';
import { digitalApi } from './digitalApi';
import type { Album, AlbumDetail, StorageUsage } from './digitalContracts';

export interface BoothAlbums {
  /** null while loading. */
  albums: readonly Album[] | null;
  usage: StorageUsage | null;
  error: string | null;
  reload: () => Promise<void>;
  /** Take over the newest state of one album after an edit or upload. */
  applyDetail: (detail: AlbumDetail) => void;
}

/** The seller's photo packs, shared by the menu editor and the pack manager. */
export function useBoothAlbums(tenantId: string): BoothAlbums {
  const [albums, setAlbums] = useState<readonly Album[] | null>(null);
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const res = await digitalApi.getBoothAlbums(tenantId);
      setAlbums(res.albums);
      setUsage(res.usage);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load your photo packs.');
    }
  }, [tenantId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const applyDetail = useCallback(({ album, usage: nextUsage }: AlbumDetail) => {
    setUsage(nextUsage);
    setAlbums((prev) => {
      const list = prev ?? [];
      return list.some((a) => a.id === album.id)
        ? list.map((a) => (a.id === album.id ? album : a))
        : [album, ...list];
    });
  }, []);

  return { albums, usage, error, reload, applyDetail };
}
