import type { HtkBridge } from '@shared/contract';

declare global {
  interface Window {
    htk: HtkBridge;
  }
}

export {};
