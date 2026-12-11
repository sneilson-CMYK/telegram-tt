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
// A window moved this close to its place along an edge of the call window lands on it
const SNAP_DISTANCE = 14;
const DEFAULT_MIN_WIDTH = 200;
const DEFAULT_MIN_HEIGHT = 160;
// Above the call toolbar. A window that is clicked comes in front of the other ones.
const BASE_Z_INDEX = 4;

let topZIndex = BASE_Z_INDEX;

type DragMode = 'move' | 'resize';

type ResizeEdges = {
  top?: boolean;
  right?: boolean;
  bottom?: boolean;
  left?: boolean;
};

// Each edge and each corner resizes the window
const RESIZE_HANDLES: { name: string; edges: ResizeEdges }[] = [
  { name: 'n', edges: { top: true } },
  { name: 'e', edges: { right: true } },
  { name: 's', edges: { bottom: true } },
  { name: 'w', edges: { left: true } },
  { name: 'ne', edges: { top: true, right: true } },
  { name: 'se', edges: { bottom: true, right: true } },
  { name: 'sw', edges: { bottom: true, left: true } },
  { name: 'nw', edges: { top: true, left: true } },
];

type Bounds = {
  minX: number;
  minY: number;
  maxRight: number;
  maxBottom: number;
};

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

  // The window stays inside the call window, which may be larger than the element the window is positioned in.
  // Both are measured in the coordinates of that element.
  const getBounds = useLastCallback((): Bounds | undefined => {
    const element = ref.current;
    const parent = element?.offsetParent;
    const bounds = element?.closest('.modal-dialog, [data-call-window]') || parent;
    if (!parent || !bounds) return undefined;

    const parentRect = parent.getBoundingClientRect();
    const boundsRect = bounds.getBoundingClientRect();
    return {
      minX: boundsRect.left - parentRect.left,
      minY: boundsRect.top - parentRect.top,
      maxRight: boundsRect.right - parentRect.left,
      maxBottom: boundsRect.bottom - parentRect.top,
    };
  });

  const fitRect = useLastCallback((newRect: CallWindowRect, shouldSnap?: boolean): CallWindowRect => {
    const bounds = getBounds();
    if (!bounds) return newRect;

    const {
      minX, minY, maxRight, maxBottom,
    } = bounds;
    const width = Math.min(newRect.width, maxRight - minX);
    const height = Math.min(newRect.height, maxBottom - minY);
    let x = Math.max(minX, Math.min(newRect.x, maxRight - width));
    let y = Math.max(minY, Math.min(newRect.y, maxBottom - height));

    if (shouldSnap) {
      x = snap(x, [minX + EDGE_MARGIN, maxRight - EDGE_MARGIN - width, minX, maxRight - width]);
      y = snap(y, [minY + EDGE_MARGIN, maxBottom - EDGE_MARGIN - height, minY, maxBottom - height]);
    }

    return {
      x, y, width, height,
    };
  });

  // The edges that are dragged move, the opposite ones stay where they are
  const resizeRect = useLastCallback((
    startRect: CallWindowRect, edges: ResizeEdges, deltaX: number, deltaY: number,
  ): CallWindowRect => {
    const bounds = getBounds();
    const startRight = startRect.x + startRect.width;
    const startBottom = startRect.y + startRect.height;
    const maxWidth = bounds
      ? (edges.left ? startRight - bounds.minX : bounds.maxRight - startRect.x) : Infinity;
    const maxHeight = bounds
      ? (edges.top ? startBottom - bounds.minY : bounds.maxBottom - startRect.y) : Infinity;

    let { width, height } = startRect;
    if (edges.right) width += deltaX;
    if (edges.left) width -= deltaX;
    if (edges.bottom) height += deltaY;
    if (edges.top) height -= deltaY;
    width = Math.max(Math.min(minWidth, maxWidth), Math.min(width, maxWidth));
    height = Math.max(Math.min(minHeight, maxHeight), Math.min(height, maxHeight));

    return {
      x: edges.left ? startRight - width : startRect.x,
      y: edges.top ? startBottom - height : startRect.y,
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

    // The call window may be in a window of its own
    const ownerWindow = ref.current?.ownerDocument.defaultView || window;
    const handleResize = () => {
      setRect((current) => current && fitRect(current));
    };

    ownerWindow.addEventListener('resize', handleResize);
    return () => {
      ownerWindow.removeEventListener('resize', handleResize);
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

  // Mouse, pen or touch. The moves are followed in the document the window is in, which may be a pop-out window.
  const startDrag = useLastCallback((e: React.PointerEvent<HTMLDivElement>, mode: DragMode, edges?: ResizeEdges) => {
    const element = ref.current;
    if (e.button !== 0 || !rect || !element) return;

    e.preventDefault();
    bringToFront();

    const startRect = rect;
    const { clientX: startX, clientY: startY, pointerId } = e;
    const { ownerDocument } = element;
    const handle = e.target as Element;
    try {
      // Keeps the moves coming when the pointer leaves the window, as over a video
      handle.setPointerCapture(pointerId);
    } catch {
      // A pointer the browser does not track, as in a synthetic event
    }

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const deltaX = moveEvent.clientX - startX;
      const deltaY = moveEvent.clientY - startY;

      setRect(mode === 'move'
        ? fitRect({ ...startRect, x: startRect.x + deltaX, y: startRect.y + deltaY }, true)
        : resizeRect(startRect, edges!, deltaX, deltaY));
    };

    const handlePointerUp = () => {
      ownerDocument.removeEventListener('pointermove', handlePointerMove);
      ownerDocument.removeEventListener('pointerup', handlePointerUp);
      ownerDocument.removeEventListener('pointercancel', handlePointerUp);
    };

    ownerDocument.addEventListener('pointermove', handlePointerMove);
    ownerDocument.addEventListener('pointerup', handlePointerUp);
    ownerDocument.addEventListener('pointercancel', handlePointerUp);
  });

  const handleHeaderPointerDown = useLastCallback((e: React.PointerEvent<HTMLDivElement>) => {
    // The buttons in the header are not handles
    if ((e.target as HTMLElement).closest('button')) return;

    startDrag(e, 'move');
  });

  // A double click on the title bar puts the window back in its place
  const handleHeaderDoubleClick = useLastCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return;

    onDock();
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
      onPointerDown={isFloating ? bringToFront : undefined}
    >
      {isFloating && (
        <div className={styles.header} onPointerDown={handleHeaderPointerDown} onDoubleClick={handleHeaderDoubleClick}>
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
      {isFloating && RESIZE_HANDLES.map(({ name, edges }) => (
        <div
          key={name}
          className={buildClassName(styles.resizeHandle, styles[`resize${name[0].toUpperCase()}${name.slice(1)}`])}
          data-resize={name}
          onPointerDown={(e) => startDrag(e, 'resize', edges)}
        />
      ))}
    </div>
  );
};

// The closest of the targets within `SNAP_DISTANCE`, or the value itself
function snap(value: number, targets: number[]) {
  let snapped = value;
  let distance = SNAP_DISTANCE;
  targets.forEach((target) => {
    const targetDistance = Math.abs(value - target);
    if (targetDistance <= distance) {
      snapped = target;
      distance = targetDistance;
    }
  });

  return snapped;
}

export default GroupCallFloatingWindow;
