/// <reference types="vite/client" />
import type { KazeBridge } from '../../preload/index.ts';

declare global {
  interface Window {
    kaze: KazeBridge;
  }
}
