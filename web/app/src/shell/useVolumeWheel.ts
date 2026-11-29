import { useEffect, useRef } from 'react';
import { useCast } from '@/desktop/castStore';
import { usePlayer } from '@/state/player';
import { nextVolumeFromWheel } from './wheelVolume';

/**
 * Mouse-wheel volume over a volume control container: attaches a native
 * `{ passive: false }` wheel listener so `preventDefault()` prevents accidental
 * scroll while stepping volume by 5% per notch. Reading state via `getState()`
 * avoids stale closures and keeps the listener attached once cleanly.
 */
export function useVolumeWheel<T extends HTMLElement = HTMLElement>(onStep?: () => void) {
  const ref = useRef<T | null>(null);
  const onStepRef = useRef(onStep);
  onStepRef.current = onStep;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      const { volume, muted, setVolume, bitPerfectStatus } = usePlayer.getState();
      const casting = Boolean(useCast.getState().session?.connected);
      if (!casting && bitPerfectStatus?.active) return;

      const current = muted ? 0 : volume;
      const next = nextVolumeFromWheel(current, e.deltaY);
      if (next === current) return;

      e.preventDefault();
      onStepRef.current?.();
      setVolume(next);
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  return ref;
}
