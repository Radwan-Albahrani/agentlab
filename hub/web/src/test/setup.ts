import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';
import type { ChatAppInfo } from '../api/types';
import { setChatApps } from '../lib/companion';
import registry from './chat-apps.json';

// the hub's /api/chat-apps, as main.tsx reads it before the app renders (apps/hub's contract test keeps it the same)
setChatApps(registry.apps as ChatAppInfo[]);

declare global {
  var __UI_SDK_STRICT__: boolean | undefined;
}
globalThis.__UI_SDK_STRICT__ = true;

// jsdom has no top layer, animations or layout; UI SDK popups need these to open
const nothing = () => undefined;
HTMLElement.prototype.showPopover = nothing;
HTMLElement.prototype.hidePopover = nothing;
Element.prototype.getAnimations = () => [];
Element.prototype.animate = () =>
  ({
    finished: Promise.resolve(),
    cancel: nothing,
    finish: nothing,
    pause: nothing,
    play: nothing,
    reverse: nothing,
    addEventListener: nothing,
    currentTime: 0,
  }) as unknown as Animation;
Element.prototype.scrollIntoView = nothing;
// nor pointer capture, which the kit's selection, switch and press take while a pointer drags them
Element.prototype.setPointerCapture = nothing;
Element.prototype.releasePointerCapture = nothing;
Element.prototype.hasPointerCapture = () => false;
Element.prototype.checkVisibility = () => true;
Element.prototype.getClientRects = () => [] as unknown as DOMRectList;
document.elementFromPoint = () => null;
document.elementsFromPoint = () => [];
globalThis.ResizeObserver = class {
  observe = nothing;
  unobserve = nothing;
  disconnect = nothing;
};
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover] { display: block !important }' }));

afterEach(cleanup);

// jsdom has no media queries: every query is false (light, motion allowed, a phone-width layout)
globalThis.matchMedia = (query: string) =>
  ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: nothing,
    removeEventListener: nothing,
    dispatchEvent: () => false,
  }) as unknown as MediaQueryList;
