import type { TeactNode } from '../../../lib/teact/teact';
import {
  useEffect, useLayoutEffect, useRef, useState,
} from '../../../lib/teact/teact';

import type { CallWindowRect } from './helpers/callLayoutPrefs';

import buildClassName from '../../../util/buildClassName';
import { getCallLayoutPrefs, updateCallLayoutPrefs } from './helpers/callLayoutPrefs';

import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';

import Button from '../../ui/Button';

import styles from './GroupCallFloatingWindow.module.scss';

const EDGE_MARGIN = 16;
const DEFAULT_MIN_WIDTH = 200;
const DEFAULT_MIN_HEIGHT = 160;
// Above the call toolbar. A window that is clicked comes in front of the other ones.
const BASE_Z_INDEX = 4;

let topZIndex = BASE_Z_INDEX;

type DragMode = 'move' | 'resize';

type OwnProps = {
  // Its place and size are remembered under this name
  id: string;
  title: string;
  // When unset, the content sits in the page where `dockedStyle` puts it, without a frame. Switching between the two
  // keeps the content in place in the DOM, which a video needs to go on playing.
  isFloating: boolean;
  // A hidden window keeps its content mounted
  isHidden?: boolean;
  dockedStyle?: string;
  defaultWidth: number;
  defaultHeight: number;
  defaultCorner: 'topRight' | 'bottomRight' | 'bottomLeft';
  // The most of the free height the window takes at first, so that two windows fit one above the other
  maxHeightShare?: number;
  // Tells the room to leave at the right at first, for what is docked there
  getDefaultInsetRight?: () => number;
  minWidth?: number;
  minHeight?: number;
  className?: string;
  headerActions?: TeactNode;
  children: TeactNode;
  onDock: NoneToVoidFunction;
  onClose: NoneToVoidFunction;
};

const GroupCallFloatingWindow = ({
  id,
  title,
  isFloating,
  isHidden,
  dockedStyle,
  defaultWidth,
  defaultHeight,
  defaultCorner,
  maxHeightShare = 1,
  getDefaultInsetRight,
  minWidth = DEFAULT_MIN_WIDTH,
  minHeight = DEFAULT_MIN_HEIGHT,
  className,
  headerActions,
  children,
  onDock,
  onClose,
}: OwnProps) => {
  const lang = useLang();
  const ref = useRef<HTMLDivElement>();

  const [rect, setRect] = useState<CallWindowRect | undefined>(() => getCallLayoutPrefs().rects?.[id]);
  const [zIndex, setZIndex] = useState(() => {
    topZIndex++;
    return topZIndex;
  });

  // The window stays inside the call window, which may be larger than the element the window is positioned in
  const fitRect = useLastCallback((newRect: CallWindowRect, mode?: DragMode): CallWindowRect => {
    const element = ref.current;
    const parent = element?.offsetParent;
    const bounds = element?.closest('.modal-dialog') || parent;
    if (!parent || !bounds) return newRect;

    const parentRect = parent.getBoundingClientRect();
    const boundsRect = bounds.getBoundingClientRect();
    const minX = boundsRect.left - parentRect.left;
    const minY = boundsRect.top - parentRect.top;
    const maxRight = boundsRect.right - parentRect.left;
    const maxBottom = boundsRect.bottom - parentRect.top;

    if (mode === 'resize') {
      return {
        ...newRect,
        width: Math.max(Math.min(minWidth, boundsRect.width), Math.min(newRect.width, maxRight - newRect.x)),
        height: Math.max(Math.min(minHeight, boundsRect.height), Math.min(newRect.height, maxBottom - newRect.y)),
      };
    }

    const width = Math.min(newRect.width, boundsRect.width);
    const height = Math.min(newRect.height, boundsRect.height);

    return {
      x: Math.max(minX, Math.min(newRect.x, maxRight - width)),
      y: Math.max(minY, Math.min(newRect.y, maxBottom - height)),
      width,
      height,
    };
  });

  // A window that has never been placed starts in its corner of the call window
  useLayoutEffect(() => {
    // A hidden window cannot be measured
    if (!isFloating || isHidden || rect) return;

    const element = ref.current;
    const parent = element?.offsetParent;
    const bounds = element?.closest('.modal-dialog') || parent;
    if (!parent || !bounds) return;

    const parentRect = parent.getBoundingClientRect();
    const boundsRect = bounds.getBoundingClientRect();
    // Clear of the call header and of the call toolbar
    const topMargin = EDGE_MARGIN * 4;
    const bottomMargin = EDGE_MARGIN * 6;
    const freeHeight = Math.max(0, boundsRect.height - topMargin - bottomMargin);
    const width = Math.min(defaultWidth, boundsRect.width - EDGE_MARGIN * 2);
    const height = Math.max(Math.min(minHeight, freeHeight), Math.min(defaultHeight, freeHeight * maxHeightShare));
    const left = boundsRect.left - parentRect.left + EDGE_MARGIN;
    const insetRight = getDefaultInsetRight?.() || 0;
    const right = Math.max(left, boundsRect.right - parentRect.left - EDGE_MARGIN - insetRight - width);
    const top = boundsRect.top - parentRect.top + topMargin;
    const bottom = boundsRect.bottom - parentRect.top - bottomMargin - height;

    setRect(fitRect({
      x: defaultCorner === 'bottomLeft' ? left : right,
      y: defaultCorner === 'topRight' ? top : Math.max(top, bottom),
      width,
      height,
    }));
  }, [
    isFloating, isHidden, rect, defaultWidth, defaultHeight, defaultCorner, maxHeightShare, getDefaultInsetRight,
    minHeight, fitRect,
  ]);

  useEffect(() => {
    if (!rect) return;

    updateCallLayoutPrefs({ rects: { ...getCallLayoutPrefs().rects, [id]: rect } });
  }, [id, rect]);

  useEffect(() => {
    if (!isFloating) return undefined;

    const handleResize = () => {
      setRect((current) => current && fitRect(current));
    };

    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
    };
  }, [isFloating, fitRect]);

  const bringToFront = useLastCallback(() => {
    if (zIndex === topZIndex) return;

    topZIndex++;
    setZIndex(topZIndex);
  });

  // A window that is shown again comes in front
  useEffect(() => {
    if (isFloating && !isHidden) bringToFront();
  }, [isFloating, isHidden, bringToFront]);

  const startDrag = useLastCallback((e: React.MouseEvent<HTMLDivElement>, mode: DragMode) => {
    if (e.button !== 0 || !rect) return;

    e.preventDefault();

    const startRect = rect;
    const { clientX: startX, clientY: startY } = e;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const deltaX = moveEvent.clientX - startX;
      const deltaY = moveEvent.clientY - startY;

      setRect(fitRect(mode === 'move' ? {
        ...startRect,
        x: startRect.x + deltaX,
        y: startRect.y + deltaY,
      } : {
        ...startRect,
        width: startRect.width + deltaX,
        height: startRect.height + deltaY,
      }, mode));
    };

    const handleMouseUp = () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
  });

  const handleHeaderMouseDown = useLastCallback((e: React.MouseEvent<HTMLDivElement>) => {
    // The buttons in the header are not handles
    if ((e.target as HTMLElement).closest('button')) return;

    startDrag(e, 'move');
  });

  const handleResizeMouseDown = useLastCallback((e: React.MouseEvent<HTMLDivElement>) => {
    startDrag(e, 'resize');
  });

  function buildStyle() {
    if (!isFloating) return dockedStyle;
    // Not placed yet
    if (!rect) return 'visibility: hidden;';

    return `left: ${rect.x}px; top: ${rect.y}px; width: ${rect.width}px; height: ${rect.height}px;`
      + ` z-index: ${zIndex};`;
  }

  return (
    <div
      ref={ref}
      className={buildClassName(
        styles.root,
        isFloating && styles.floating,
        isFloating && isHidden && styles.hidden,
        className,
      )}
      style={buildStyle()}
      onMouseDown={isFloating ? bringToFront : undefined}
    >
      {isFloating && (
        <div className={styles.header} onMouseDown={handleHeaderMouseDown}>
          <span className={styles.title}>{title}</span>
          {headerActions}
          <Button
            round
            size="tiny"
            color="translucent"
            className={styles.headerButton}
            ariaLabel={lang('GroupCallDock')}
            iconName="collapse-modal"
            onClick={onDock}
          />
          <Button
            round
            size="tiny"
            color="translucent"
            className={styles.headerButton}
            ariaLabel={lang('Close')}
            iconName="close"
            onClick={onClose}
          />
        </div>
      )}
      {children}
      {isFloating && <div className={styles.resizeHandle} onMouseDown={handleResizeMouseDown} />}
    </div>
  );
};

export default GroupCallFloatingWindow;
