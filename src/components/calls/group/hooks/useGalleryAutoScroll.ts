import type { ElementRef } from '../../../../lib/teact/teact';
import { useEffect } from '../../../../lib/teact/teact';

import { requestMeasure, requestMutation } from '../../../../lib/fasterdom/fasterdom';

// How long the gallery stays still after it was last touched
const IDLE_DELAY = 6000;
// In CSS pixels per second
const SCROLL_SPEED = 25;
// How long the gallery rests at its top and at its bottom
const END_PAUSE = 4000;
// A gallery that can scroll less than this stays still
const MIN_SCROLL_RANGE = 8;
// A long gap between two frames, as in a tab in the background, does not make the gallery jump
const MAX_FRAME_GAP = 100;
// A gallery found further than this from where it was put has been moved by something else
const POSITION_TOLERANCE = 2;

const INTERACTION_EVENTS = ['wheel', 'pointerdown', 'pointermove', 'touchstart', 'keydown'] as const;

// Scrolls the gallery slowly to its bottom and back up while nobody touches it, so that every video comes into
// sight. Moving the mouse over the gallery, scrolling it or clicking in it stops it for a while.
export default function useGalleryAutoScroll(ref: ElementRef<HTMLElement>, isDisabled?: boolean) {
  useEffect(() => {
    const gallery = ref.current;
    if (!gallery || isDisabled) return undefined;

    const element: HTMLElement = gallery;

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
        position = Math.min(Math.max(position + direction * SCROLL_SPEED * (elapsed / 1000), 0), maxTop);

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
  }, [ref, isDisabled]);
}
