import type { ElementRef } from '../../../../lib/teact/teact';
import { useEffect } from '../../../../lib/teact/teact';

import { requestMeasure, requestMutation } from '../../../../lib/fasterdom/fasterdom';

// How long the gallery stays still after it was last touched
const IDLE_DELAY = 6000;
// In CSS pixels per second
const SCROLL_SPEEDS = { slow: 25, fast: 70 };
// In page mode, how long each page stays before the next row of tiles comes to the top
const PAGE_DURATION = 8000;
// How long the gallery rests at its top and at its bottom
const END_PAUSE = 4000;
// A gallery that can scroll less than this stays still
const MIN_SCROLL_RANGE = 8;
// A long gap between two frames, as in a tab in the background, does not make the gallery jump
const MAX_FRAME_GAP = 100;
// A gallery found further than this from where it was put has been moved by something else
const POSITION_TOLERANCE = 2;
// In page mode, the space kept above the row that comes to the top
const PAGE_GAP = 4;

const INTERACTION_EVENTS = ['wheel', 'pointerdown', 'pointermove', 'touchstart', 'keydown'] as const;

export type GalleryAutoScrollMode = 'off' | 'slow' | 'fast' | 'pages';

// Scrolls the gallery to its bottom and back up while nobody touches it, so that every video comes into sight: slowly
// and smoothly, or a page at a time with whole rows of tiles. Moving the mouse over the gallery, scrolling it or
// clicking in it stops it for a while.
export default function useGalleryAutoScroll(
  ref: ElementRef<HTMLElement>,
  isDisabled?: boolean,
  mode: GalleryAutoScrollMode = 'off',
  // Changes when the gallery is put in another window, as a new element or moved there
  windowKey?: Window,
) {
  useEffect(() => {
    const gallery = ref.current;
    if (!gallery || isDisabled || mode === 'off') return undefined;

    const element: HTMLElement = gallery;
    if (mode === 'pages') return turnPages(element);

    const scrollSpeed = SCROLL_SPEEDS[mode];

    const ownerWindow = element.ownerDocument.defaultView || window;
    let direction = 1;
    let position: number | undefined;
    let writtenTop: number | undefined;
    let lastFrameTime: number | undefined;
    let frameId: number | undefined;
    let timeoutId: number | undefined;
    let lastPointer: string | undefined;
    let isActive = true;

    function stop() {
      if (frameId !== undefined) ownerWindow.cancelAnimationFrame(frameId);
      if (timeoutId !== undefined) ownerWindow.clearTimeout(timeoutId);
      frameId = undefined;
      timeoutId = undefined;
      lastFrameTime = undefined;
    }

    function scheduleFrame() {
      frameId = ownerWindow.requestAnimationFrame(handleFrame);
    }

    function waitFor(delay: number) {
      stop();
      timeoutId = ownerWindow.setTimeout(() => {
        timeoutId = undefined;
        scheduleFrame();
      }, delay);
    }

    function handleFrame(time: number) {
      frameId = undefined;

      requestMeasure(() => {
        if (!isActive || frameId !== undefined || timeoutId !== undefined) return;
        if (!element.isConnected) {
          stop();
          return;
        }

        const maxTop = element.scrollHeight - element.clientHeight;
        if (maxTop < MIN_SCROLL_RANGE) {
          waitFor(END_PAUSE);
          return;
        }

        const currentTop = element.scrollTop;
        if (position === undefined || writtenTop === undefined
          || Math.abs(currentTop - writtenTop) > POSITION_TOLERANCE) {
          position = currentTop;
        }

        const elapsed = lastFrameTime === undefined ? 0 : Math.min(time - lastFrameTime, MAX_FRAME_GAP);
        lastFrameTime = time;
        position = Math.min(Math.max(position + direction * scrollSpeed * (elapsed / 1000), 0), maxTop);

        // The screen shows whole device pixels only, so smaller steps would cost a frame for nothing
        const pixelRatio = ownerWindow.devicePixelRatio || 1;
        const top = Math.round(position * pixelRatio) / pixelRatio;
        if (top !== writtenTop) {
          writtenTop = top;
          requestMutation(() => {
            element.scrollTop = top;
          });
        }

        const isAtEnd = direction > 0 ? position >= maxTop : position <= 0;
        if (isAtEnd) {
          direction = -direction;
          waitFor(END_PAUSE);
        } else {
          scheduleFrame();
        }
      });
    }

    const handleInteraction = (e: Event) => {
      // The browser may report the mouse as moved when only the videos have moved under it
      if (e instanceof PointerEvent && e.type === 'pointermove') {
        const pointer = `${e.screenX},${e.screenY}`;
        if (pointer === lastPointer) return;
        lastPointer = pointer;
      }

      waitFor(IDLE_DELAY);
    };

    INTERACTION_EVENTS.forEach((type) => {
      element.addEventListener(type, handleInteraction, { passive: true });
    });
    waitFor(IDLE_DELAY);

    return () => {
      isActive = false;
      stop();
      INTERACTION_EVENTS.forEach((type) => {
        element.removeEventListener(type, handleInteraction);
      });
    };
  }, [ref, isDisabled, mode, windowKey]);
}

// Every `PAGE_DURATION` the row cut off at the bottom comes to the top, or the gallery goes back to its top at the end
function turnPages(element: HTMLElement) {
  const ownerWindow = element.ownerDocument.defaultView || window;
  let timeoutId: number | undefined;
  let lastPointer: string | undefined;

  function schedule(delay: number) {
    if (timeoutId !== undefined) ownerWindow.clearTimeout(timeoutId);
    timeoutId = ownerWindow.setTimeout(turn, delay);
  }

  function turn() {
    timeoutId = undefined;
    if (!element.isConnected) return;

    requestMeasure(() => {
      const maxTop = element.scrollHeight - element.clientHeight;
      if (maxTop < MIN_SCROLL_RANGE) {
        schedule(PAGE_DURATION);
        return;
      }

      const containerTop = element.getBoundingClientRect().top;
      const viewBottom = element.scrollTop + element.clientHeight;
      // Tops of the tile rows, in the gallery's scrolled content
      const tops = Array.from(element.children)
        .map((child) => {
          const rect = child.getBoundingClientRect();
          return rect.height ? {
            top: rect.top - containerTop + element.scrollTop,
            bottom: rect.bottom - containerTop + element.scrollTop,
          } : undefined;
        })
        .filter(Boolean);
      const cutRow = tops
        .filter(({ top, bottom }) => bottom > viewBottom + POSITION_TOLERANCE)
        .sort((a, b) => a.top - b.top)[0];
      const isAtEnd = element.scrollTop >= maxTop - POSITION_TOLERANCE || !cutRow;
      const nextTop = isAtEnd ? 0 : Math.min(Math.max(cutRow.top - PAGE_GAP, 0), maxTop);

      requestMutation(() => {
        element.scrollTo({ top: nextTop, behavior: 'smooth' });
      });
      schedule(PAGE_DURATION);
    });
  }

  const handleInteraction = (e: Event) => {
    if (e instanceof PointerEvent && e.type === 'pointermove') {
      const pointer = `${e.screenX},${e.screenY}`;
      if (pointer === lastPointer) return;
      lastPointer = pointer;
    }

    schedule(IDLE_DELAY);
  };

  INTERACTION_EVENTS.forEach((type) => {
    element.addEventListener(type, handleInteraction, { passive: true });
  });
  schedule(PAGE_DURATION);

  return () => {
    if (timeoutId !== undefined) ownerWindow.clearTimeout(timeoutId);
    INTERACTION_EVENTS.forEach((type) => {
      element.removeEventListener(type, handleInteraction);
    });
  };
}
