import type { Bridge, DetectedExtension } from '@bitchord/shared/bridge';
import { createTauriBridge, isTauriDesktop } from '@/desktop/tauriBridge';
import { queryClient } from '@/lib/queryClient';
import { extensionQueryKey } from './useExtension';

let desktopBridge: Bridge | null = null;

/** The detected extension's bridge, for code outside React; null when it isn't installed. */
export function getBridge(): Bridge | null {
  const detected = queryClient.getQueryData<DetectedExtension | null>(extensionQueryKey)?.bridge ?? null;
  if (detected) return detected;
  // On desktop, fall back immediately so callers before useExtension() resolves still reach Tauri IPC.
  if (isTauriDesktop()) {
    return (desktopBridge ??= createTauriBridge());
  }
  return null;
}
