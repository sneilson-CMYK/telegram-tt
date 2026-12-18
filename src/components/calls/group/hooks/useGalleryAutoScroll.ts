import type { ElementRef } from '../../../../lib/teact/teact';
import { useEffect } from '../../../../lib/teact/teact';

import { requestMeasure, requestMutation } from '../../../../lib/fasterdom/fasterdom';

// How long the gallery stays still after it was last touched
const IDLE_DELAY = 6000;
// In CSS pixels per second
const SCROLL_SPEEDS = { slow: 25, fast: 70 };
// In page mode, how long each page stays before the next tiles come to the left
const PAGE_DURATION = 8000;
// How long the gallery rests at each of its ends
const END_PAUSE = 4000;
// A gallery that can scroll less than this stays still
const MIN_SCROLL_RANGE = 8;
// A long gap between two frames, as in a tab in the background, does not make the gallery jump
const MAX_FRAME_GAP = 100;
// A gallery found further than this from where it was put has been moved by something else
const POSITION_TOLERANCE = 2;
// In page mode, the space kept before the tile that comes to the left
const PAGE_GAP = 4;

const INTERACTION_EVENTS = ['wheel', 'pointerdown', 'pointermove', 'touchstart', 'keydown'] as const;

export type GalleryAutoScrollMode = 'off' | 'slow' | 'fast' | 'pages';

// Scrolls the gallery to its end and back while nobody touches it, so that every video comes into sight: slowly and
// smoothly, or a page at a time starting with a whole tile. Moving the mouse over the gallery, scrolling it or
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
    let writtenLeft: number | undefined;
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

        const maxLeft = element.scrollWidth - element.clientWidth;
        if (maxLeft < MIN_SCROLL_RANGE) {
          waitFor(END_PAUSE);
          return;
        }

        const currentLeft = element.scrollLeft;
        if (position === undefined || writtenLeft === undefined
          || Math.abs(currentLeft - writtenLeft) > POSITION_TOLERANCE) {
          position = currentLeft;
        }

        const elapsed = lastFrameTime === undefined ? 0 : Math.min(time - lastFrameTime, MAX_FRAME_GAP);
        lastFrameTime = time;
        position = Math.min(Math.max(position + direction * scrollSpeed * (elapsed / 1000), 0), maxLeft);

        // The screen shows whole device pixels only, so smaller steps would cost a frame for nothing
        const pixelRatio = ownerWindow.devicePixelRatio || 1;
        const left = Math.round(position * pixelRatio) / pixelRatio;
        if (left !== writtenLeft) {
          writtenLeft = left;
          requestMutation(() => {
            element.scrollLeft = left;
          });
        }

        const isAtEnd = direction > 0 ? position >= maxLeft : position <= 0;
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

// Every `PAGE_DURATION` the tile cut off at the right comes to the left, or the gallery goes back to its start at the end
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
      const { scrollLeft, clientWidth } = element;
      const maxLeft = element.scrollWidth - clientWidth;
      if (maxLeft < MIN_SCROLL_RANGE) {
        schedule(PAGE_DURATION);
        return;
      }

      const containerLeft = element.getBoundingClientRect().left;
      const viewRight = scrollLeft + clientWidth;
      // Where the tiles start and end, in the gallery's scrolled content
      const cutTile = Array.from(element.children)
        .map((child) => {
          const rect = child.getBoundingClientRect();
          return rect.width ? {
            left: rect.left - containerLeft + scrollLeft,
            right: rect.right - containerLeft + scrollLeft,
          } : undefined;
        })
        .filter(Boolean)
        .filter(({ right }) => right > viewRight + POSITION_TOLERANCE)
        .sort((a, b) => a.left - b.left)[0];
      const isAtEnd = scrollLeft >= maxLeft - POSITION_TOLERANCE || !cutTile;
      let nextLeft = 0;
      if (!isAtEnd) {
        const tileLeft = cutTile.left - PAGE_GAP;
        // A tile wider than the gallery is already at the left, and is passed a view at a time
        nextLeft = Math.min(tileLeft > scrollLeft + POSITION_TOLERANCE ? tileLeft : viewRight, maxLeft);
      }

      requestMutation(() => {
        element.scrollTo({ left: nextLeft, behavior: 'smooth' });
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
