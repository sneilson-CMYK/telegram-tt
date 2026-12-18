import type {
  ElementRef } from '../../../../lib/teact/teact';
import {
  useEffect, useMemo, useRef, useState,
} from '../../../../lib/teact/teact';

import { GROUP_CALL_VIDEO_HEIGHTS, setGroupCallVideoHeights } from '../../../../lib/vibecalls';

import useLastCallback from '../../../../hooks/useLastCallback';
import usePreviousDeprecated from '../../../../hooks/usePreviousDeprecated';
import useResizeObserver from '../../../../hooks/useResizeObserver';
import useThrottledCallback from '../../../../hooks/useThrottledCallback';

const PADDING_HORIZONTAL = 6;
const PADDING_VERTICAL = 6;
const PREFERRED_PANEL_VIDEO_HEIGHT = 240;
const MAX_PANEL_VIDEO_ASPECT_RATIO = 0.75;
const DEFAULT_ASPECT_RATIO = 16 / 9;
const MIN_ASPECT_RATIO = 0.5;
const MAX_ASPECT_RATIO = 2.5;
// Pinned videos narrower than this become columns spanning several rows of the other pinned videos
const MAX_PORTRAIT_ASPECT_RATIO = 0.8;
const PORTRAIT_ROW_SPAN = 2;
// Portrait columns are skipped when the pinned videos cover less than this share of the area they cover in plain rows
const MIN_PORTRAIT_COLUMNS_AREA_SCALE = 0.7;
// Rows shorter than this make the grid scroll instead of shrinking further
const MIN_ROW_HEIGHT = 180;
// A floating grid is a small window, where smaller tiles show more of the call
const MIN_FLOATING_ROW_HEIGHT = 96;
const MAX_ROW_SCALE = 1.5;
const FIT_SEARCH_ITERATIONS = 20;
// Rows of different heights replace rows of one height only when no row gets smaller than this share of it
const MIN_BALANCED_ROW_SCALE = 0.75;
const REGION_GAP = 10;
const MIN_REGION_SIZE = 120;
// Share of the container the grid keeps when the pinned videos could fill all of it
const MIN_GRID_SHARE = 0.2;
const ROW_HEIGHT_EPSILON = 1;
const MAX_DEVICE_PIXEL_RATIO = 2;
// Videos within this many viewports of the visible part of the grid keep playing
const GRID_PRELOAD_VIEWPORTS = 0.5;
// A video that leaves that part keeps coming for this long, so that scrolling back and forth, by hand or by itself,
// does not stop and restart it
const OFFSCREEN_KEEP_DURATION = 5000;
const GRID_SCROLL_THROTTLE = 200;
// The grid scrollbar can only be measured once the grid is wider than it
const MIN_MEASURABLE_GRID_WIDTH = 50;
const [LOWEST_LAYER_HEIGHT, MIDDLE_LAYER_HEIGHT] = GROUP_CALL_VIDEO_HEIGHTS;
// A tile taller than the lowest layer by this factor asks for the middle one
const MIDDLE_LAYER_MIN_SCALE = 1.2;
// A tile that has the middle layer keeps it until it gets smaller than this
const MIDDLE_LAYER_KEEP_SCALE = 0.95;

export type VideoLayout = {
  participantId: string;
  type: 'video' | 'screen';
  x: number;
  y: number;
  width: number;
  height: number;
  shouldRemount?: boolean;
  isRemounted?: boolean;
  // Rendered among the pinned videos instead of the scrollable grid
  isOnStage?: boolean;
  noAnimate?: boolean;
  isRemoved?: boolean;
  orderKey: number;
};

export type VideoParticipant = {
  id: string;
  type: 'video' | 'screen';
};

export type VideoSplitOrientation = 'bottom' | 'right';

// Where the grid sits relative to the pinned videos, and its share of the container along that axis
export type VideoSplit = {
  orientation: VideoSplitOrientation;
  ratio: number;
};

// The grid of the videos that are not pinned shares the container with the pinned ones (`docked`), has a window
// of its own (`floating`), or is not shown at all (`hidden`)
export type VideoGalleryMode = 'docked' | 'floating' | 'hidden';

export type VideoRegions = {
  stageStyle: string;
  // Not set for a floating grid, which is placed by its window
  gridStyle?: string;
  splitterStyle?: string;
  orientation?: VideoSplitOrientation;
  // The grid shows its scrollbar only when its videos do not fit
  isGridScrollable?: boolean;
  // The grid also fills the room the pinned videos leave in their region, so it lets the pointer through to them
  isGridWrapped?: boolean;
};

type GridRect = Pick<VideoLayout, 'x' | 'y' | 'width' | 'height'>;
type Size = Pick<VideoLayout, 'width' | 'height'>;
type Placement = Pick<VideoLayout, 'orderKey' | 'isOnStage' | 'isRemounted'>;
type CalculatedRegions = {
  stage?: GridRect;
  grid?: GridRect;
  splitter?: GridRect;
  orientation?: VideoSplitOrientation;
  stageRects: GridRect[];
};
type WrappedGrid = {
  stage: GridRect;
  stageRects: GridRect[];
  grid: GridRect;
  gridRects: GridRect[];
};

const HIDDEN_REGION_STYLE = 'visibility: hidden; width: 0; height: 0;';
const EMPTY_REGIONS: VideoRegions = { stageStyle: HIDDEN_REGION_STYLE, gridStyle: HIDDEN_REGION_STYLE };

export default function useGroupCallVideoLayout({
  primaryContainerRef,
  gridContainerRef,
  secondaryContainerRef,
  videoParticipants,
  isLandscapeLayout,
  pinnedVideos,
  magnifiedVideo,
  videoAspectRatios,
  split,
  galleryMode,
  gridWindow,
  tileScale = 1,
  isDataSaver,
}: {
  primaryContainerRef: ElementRef<HTMLDivElement>;
  gridContainerRef: ElementRef<HTMLDivElement>;
  secondaryContainerRef: ElementRef<HTMLDivElement>;
  videoParticipants: VideoParticipant[];
  isLandscapeLayout: boolean;
  pinnedVideos: VideoParticipant[];
  magnifiedVideo: VideoParticipant | undefined;
  videoAspectRatios: Record<string, number>;
  split: VideoSplit | undefined;
  galleryMode: VideoGalleryMode;
  // The window of its own the grid was dragged out into
  gridWindow?: Window;
  // Scales the smallest tile the grid shrinks to before it scrolls: larger tiles, or more of them in sight
  tileScale?: number;
  // Every video comes in the lowest layer, the one that takes the least data
  isDataSaver?: boolean;
}) {
  const [videoLayout, setVideoLayout] = useState<VideoLayout[]>([]);
  const [panelOffset, setPanelOffset] = useState(0);
  const [regions, setRegions] = useState(EMPTY_REGIONS);
  const layoutRef = useRef<VideoLayout[]>([]);
  // Order keys never change for a video: a changed key makes Teact move the DOM node, which restarts its playback
  const placementsRef = useRef(new Map<string, Placement>());
  const nextOrderKeyRef = useRef(1);
  const scrollbarWidthRef = useRef(0);
  // Videos that currently ask for the middle layer
  const middleLayerKeysRef = useRef(new Set<string>());
  // When each video of the grid was last in or near sight
  const lastVisibleTimesRef = useRef(new Map<string, number>());
  const offscreenTimeoutRef = useRef<number | undefined>();
  const videosCount = videoParticipants.length;
  const prevVideosCount = usePreviousDeprecated(videosCount);
  const prevVideoParticipants = usePreviousDeprecated(videoParticipants);
  const removedVideoParticipants = useMemo(() => {
    return prevVideoParticipants?.filter(
      ({ id, type }) => !videoParticipants.some((p) => p.id === id && p.type === type),
    );
  }, [prevVideoParticipants, videoParticipants]);

  const updateVideoQualities = useLastCallback(() => {
    const gridContainer = gridContainerRef.current;
    const scrollTop = gridContainer?.scrollTop || 0;
    const viewportHeight = gridContainer?.clientHeight || 0;
    const preloadHeight = viewportHeight * GRID_PRELOAD_VIEWPORTS;
    const pixelRatio = Math.min(window.devicePixelRatio || 1, MAX_DEVICE_PIXEL_RATIO);

    const shownItems = layoutRef.current.filter((item) => !item.isRemoved);
    const items = shownItems.filter((item) => item.height > 0);
    const stageItems = items.filter((item) => item.isOnStage);
    // The server serves the videos in the order they are listed, so the others follow in reading order
    const otherItems = items.filter((item) => !item.isOnStage).sort((a, b) => a.y - b.y || a.x - b.x);
    // The grid has no height until its region is applied, so nothing can be told about its visible part yet
    const checkIsVisible = (item: VideoLayout) => item.isRemounted || !viewportHeight || (
      item.y + item.height > scrollTop - preloadHeight
      && item.y < scrollTop + viewportHeight + preloadHeight
    );
    const visibleOtherItemsCount = otherItems.filter(checkIsVisible).length;

    const now = Date.now();
    const lastVisibleTimes = lastVisibleTimesRef.current;
    let nextOffscreenExpiry: number | undefined;
    // In sight, or out of it for a moment only
    const checkIsKept = (item: VideoLayout) => {
      const key = buildVideoKey(item.participantId, item.type);
      if (checkIsVisible(item)) {
        lastVisibleTimes.set(key, now);
        return true;
      }

      const keepUntil = (lastVisibleTimes.get(key) ?? -Infinity) + OFFSCREEN_KEEP_DURATION;
      if (keepUntil <= now) return false;

      nextOffscreenExpiry = Math.min(nextOffscreenExpiry ?? Infinity, keepUntil);
      return true;
    };

    // The full layer takes several times the data of the middle one, so only a video shown alone asks for it.
    // The magnified video does too, see below.
    const isLoneVideo = stageItems.length === 1 && !visibleOtherItemsCount;

    // The other videos get one of the two lower layers. Switching layers interrupts the picture, and the rows
    // change their height a little whenever a video comes or goes, so a tile near the limit keeps its layer.
    const middleLayerKeys = new Set<string>();
    const pickLayerHeight = (item: VideoLayout) => {
      const key = buildVideoKey(item.participantId, item.type);
      const scale = item.height * pixelRatio / LOWEST_LAYER_HEIGHT;
      const minScale = middleLayerKeysRef.current.has(key) ? MIDDLE_LAYER_KEEP_SCALE : MIDDLE_LAYER_MIN_SCALE;
      if (scale <= minScale) return LOWEST_LAYER_HEIGHT;

      middleLayerKeys.add(key);
      return MIDDLE_LAYER_HEIGHT;
    };

    const displayHeights: Record<string, number> = {};
    const requestHeight = (item: VideoLayout, height: number) => {
      const key = buildVideoKey(item.participantId, item.type);
      // The magnified video is listed first
      if (displayHeights[key] === undefined) {
        displayHeights[key] = isDataSaver && height > 0 ? Math.min(height, LOWEST_LAYER_HEIGHT) : height;
      }
    };

    const primaryContainer = primaryContainerRef.current;
    const magnifiedKey = magnifiedVideo && buildVideoKey(magnifiedVideo.id, magnifiedVideo.type);
    const magnifiedItem = items.find((item) => buildVideoKey(item.participantId, item.type) === magnifiedKey);
    if (primaryContainer && magnifiedItem) {
      // A magnified video is shown as large as the whole container allows
      const containerSize = getContentSize(primaryContainer);
      const aspectRatio = videoAspectRatios[magnifiedKey!] || DEFAULT_ASPECT_RATIO;
      requestHeight(magnifiedItem, Math.min(containerSize.height, containerSize.width / aspectRatio) * pixelRatio);
    }
    stageItems.forEach((item) => {
      requestHeight(item, isLoneVideo ? item.height * pixelRatio : pickLayerHeight(item));
    });
    otherItems.forEach((item) => {
      requestHeight(item, checkIsKept(item) ? pickLayerHeight(item) : 0);
    });
    const otherKeys = new Set(otherItems.map((item) => buildVideoKey(item.participantId, item.type)));
    Array.from(lastVisibleTimes.keys()).forEach((key) => {
      if (!otherKeys.has(key)) lastVisibleTimes.delete(key);
    });

    // The videos kept out of sight are let go once their time is up, even when nothing else changes
    window.clearTimeout(offscreenTimeoutRef.current);
    offscreenTimeoutRef.current = nextOffscreenExpiry !== undefined
      ? window.setTimeout(updateVideoQualities, nextOffscreenExpiry - now + 1)
      : undefined;
    // A tile has no size until its container is measured. Its video keeps coming in the lowest layer meanwhile.
    shownItems.forEach((item) => {
      requestHeight(item, LOWEST_LAYER_HEIGHT);
    });
    middleLayerKeysRef.current = middleLayerKeys;

    setGroupCallVideoHeights(displayHeights);
  });

  const recalculateLayout = useLastCallback(() => {
    const primaryContainer = primaryContainerRef.current;
    const secondaryContainer = secondaryContainerRef.current;
    if (!secondaryContainer) return;

    const removed = prevVideosCount !== undefined && prevVideosCount > videosCount
      ? prevVideosCount - videosCount : 0;

    const placements = placementsRef.current;
    const placeVideo = ({ id, type }: VideoParticipant, isOnStage: boolean, isRemounted: boolean) => {
      const key = buildVideoKey(id, type);
      let orderKey = placements.get(key)?.orderKey;
      if (orderKey === undefined) {
        orderKey = nextOrderKeyRef.current;
        nextOrderKeyRef.current++;
      }

      const placement = { orderKey, isOnStage, isRemounted };
      placements.set(key, placement);
      return placement;
    };
    const getAspectRatio = ({ id, type }: VideoParticipant) => (
      videoAspectRatios[buildVideoKey(id, type)] || DEFAULT_ASPECT_RATIO
    );

    const layout: VideoLayout[] = [];
    const primarySize = primaryContainer && isLandscapeLayout ? getContentSize(primaryContainer) : undefined;
    let newRegions = EMPTY_REGIONS;
    let newPanelOffset = 0;

    if (primarySize) {
      // Pinned videos take the stage, the rest fill the grid in the remaining space
      const pinnedParticipants: VideoParticipant[] = [];
      const gridParticipants: VideoParticipant[] = [];
      videoParticipants.forEach((video) => {
        const isPinned = pinnedVideos.some((pinned) => isSameVideo(pinned, video));
        (isPinned ? pinnedParticipants : gridParticipants).push(video);
      });

      // Only a docked grid takes room from the pinned videos
      const isGridDocked = galleryMode === 'docked';
      const {
        stage: splitStage, grid, splitter, orientation, stageRects: splitStageRects,
      } = calculateRegions(
        primarySize, pinnedParticipants.map(getAspectRatio), isGridDocked && gridParticipants.length > 0, split,
      );
      const splitGrid = isGridDocked ? grid : undefined;
      const minGridRowHeight = (isGridDocked ? MIN_ROW_HEIGHT : MIN_FLOATING_ROW_HEIGHT) * tileScale;
      const gridAspectRatios = gridParticipants.map(getAspectRatio);
      const wrapped = splitStage && splitGrid && orientation
        ? calculateWrappedGrid(splitStage, splitGrid, orientation, splitStageRects, gridAspectRatios, minGridRowHeight)
        : undefined;
      const stage = wrapped ? wrapped.stage : splitStage;
      const stageRects = wrapped ? wrapped.stageRects : splitStageRects;
      const dockedGrid = wrapped ? wrapped.grid : splitGrid;

      const gridContainer = gridContainerRef.current;
      if (gridContainer && gridContainer.offsetWidth > MIN_MEASURABLE_GRID_WIDTH) {
        // Measured while the grid shows its scrollbar, and kept for when it shows it again
        const scrollbarWidth = gridContainer.offsetWidth - gridContainer.clientWidth;
        if (scrollbarWidth) scrollbarWidthRef.current = scrollbarWidth;
      }
      let gridRects: GridRect[] | undefined;
      let isGridScrollable = false;
      if (wrapped) {
        gridRects = wrapped.gridRects;
      } else if (dockedGrid) {
        const gridSize = { width: dockedGrid.width, height: dockedGrid.height };
        gridRects = calculateJustifiedRects(gridSize, gridAspectRatios, false, minGridRowHeight);
        isGridScrollable = checkIsOverflowing(gridRects, gridSize.height);
        if (isGridScrollable) {
          gridRects = calculateJustifiedRects(
            { ...gridSize, width: Math.max(0, gridSize.width - scrollbarWidthRef.current) },
            gridAspectRatios,
            false,
            minGridRowHeight,
          );
        }
      } else if (galleryMode === 'floating' && gridContainer) {
        // A floating grid fills its window, without the scrollbar when it shows one
        const gridSize = getContentSize(gridContainer);
        gridRects = calculateJustifiedRects(gridSize, gridAspectRatios, false, minGridRowHeight);
        isGridScrollable = checkIsOverflowing(gridRects, gridSize.height);
      }

      pinnedParticipants.forEach((video, i) => {
        layout.push({
          ...stageRects[i],
          ...placeVideo(video, true, false),
          participantId: video.id,
          type: video.type,
        });
      });
      // The videos of a hidden grid get no tile, so they are not asked from the server either
      if (gridRects) {
        const rects = gridRects;
        gridParticipants.forEach((video, i) => {
          layout.push({
            ...rects[i],
            ...placeVideo(video, false, false),
            participantId: video.id,
            type: video.type,
          });
        });
      }

      newRegions = {
        stageStyle: buildRegionStyle(stage),
        gridStyle: galleryMode === 'floating' ? undefined : buildRegionStyle(dockedGrid),
        splitterStyle: splitter && buildRegionStyle(splitter),
        orientation,
        isGridScrollable,
        isGridWrapped: Boolean(wrapped),
      };
    } else {
      const {
        x: secondaryInitialX,
        y: secondaryInitialY,
        width: secondaryContainerWidth,
      } = secondaryContainer.getBoundingClientRect();
      const isRemounted = true;

      const isFirstBig = videosCount % 2 === 1;
      const columns = 2;
      const rows = Math.ceil(videosCount / columns);
      const smallWidth = (secondaryContainerWidth - (columns - 1) * PADDING_HORIZONTAL) / columns;
      const bigHeight = Math.min(PREFERRED_PANEL_VIDEO_HEIGHT, secondaryContainerWidth * MAX_PANEL_VIDEO_ASPECT_RATIO);
      newPanelOffset = Math.max(0, isFirstBig
        ? (bigHeight + (rows - 1) * smallWidth + (rows - 1) * PADDING_VERTICAL)
        : rows * smallWidth + (rows - 1) * PADDING_VERTICAL);

      videoParticipants.forEach((video, i) => {
        const isBig = isFirstBig && i === 0;
        const width = isBig ? secondaryContainerWidth : smallWidth;
        const height = isBig ? bigHeight : smallWidth;

        const realIndex = isFirstBig && i !== 0 ? i + 1 : i;

        const x = (isRemounted ? 0 : secondaryInitialX) + (realIndex % columns) * (width + PADDING_HORIZONTAL);
        const y = (isRemounted ? 0 : secondaryInitialY) + (isFirstBig && i !== 0 ? (
          bigHeight + PADDING_VERTICAL
          + (Math.floor(realIndex / columns) - 1) * (height + PADDING_VERTICAL)
        ) : (
          Math.floor(realIndex / columns) * (height + PADDING_VERTICAL)
        ));
        layout.push({
          x,
          y,
          width,
          height,
          shouldRemount: !isRemounted,
          noAnimate: true,
          ...placeVideo(video, false, isRemounted),
          participantId: video.id,
          type: video.type,
        });
      });
    }

    if (removedVideoParticipants) {
      for (let i = 0; i < removed; i++) {
        const { id, type } = removedVideoParticipants[i];
        const placement = placements.get(buildVideoKey(id, type));
        if (!placement) continue;

        layout.push({
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          isRemoved: true,
          ...placement,
          participantId: id,
          type,
        });
      }
    }

    // Rendering in order key order keeps the existing DOM nodes in place
    layout.sort((a, b) => a.orderKey - b.orderKey);

    layoutRef.current = layout;
    setPanelOffset(newPanelOffset);
    setRegions(newRegions);
    setVideoLayout(layout);
    updateVideoQualities();
  });

  useEffect(recalculateLayout, [
    recalculateLayout, videoParticipants, isLandscapeLayout, pinnedVideos, videoAspectRatios, split, galleryMode,
    tileScale,
  ]);
  useEffect(updateVideoQualities, [updateVideoQualities, magnifiedVideo, isDataSaver]);
  useEffect(() => () => {
    window.clearTimeout(offscreenTimeoutRef.current);
  }, []);

  useResizeObserver(primaryContainerRef, recalculateLayout, !primaryContainerRef.current);
  // Catches the grid getting wide enough to measure its scrollbar
  useResizeObserver(gridContainerRef, recalculateLayout, !gridContainerRef.current);
  useResizeObserver(secondaryContainerRef, recalculateLayout, !secondaryContainerRef.current);
  // The observers follow the layout of this window only, so a grid in a window of its own is measured on its resizes
  useEffect(() => {
    recalculateLayout();
    if (!gridWindow) return undefined;

    gridWindow.addEventListener('resize', recalculateLayout);
    return () => {
      gridWindow.removeEventListener('resize', recalculateLayout);
    };
  }, [gridWindow, recalculateLayout]);

  const handleGridScroll = useThrottledCallback(updateVideoQualities, [updateVideoQualities], GRID_SCROLL_THROTTLE);

  return {
    videoLayout, panelOffset, regions, handleGridScroll,
  };
}

export function isSameVideo(a: VideoParticipant, b: VideoParticipant) {
  return a.id === b.id && a.type === b.type;
}

export function buildVideoKey(id: string, type: VideoParticipant['type']) {
  return `${id}_${type}`;
}

function getContentSize(container: HTMLElement): Size {
  const {
    paddingLeft, paddingRight, paddingTop, paddingBottom,
  } = getComputedStyle(container);

  return {
    width: container.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight),
    height: container.clientHeight - parseFloat(paddingTop) - parseFloat(paddingBottom),
  };
}

function buildRegionStyle(region?: GridRect) {
  if (!region) return HIDDEN_REGION_STYLE;

  return `left: ${region.x}px; top: ${region.y}px; width: ${region.width}px; height: ${region.height}px;`;
}

// Splits the container between the pinned videos (the stage) and the grid of the other ones.
// Without a user-defined split, the grid goes below or beside the stage, whichever keeps the pinned videos larger,
// and takes all the space they leave.
function calculateRegions(
  container: Size, pinnedAspectRatios: number[], hasGrid: boolean, split?: VideoSplit,
): CalculatedRegions {
  const fullRegion: GridRect = { x: 0, y: 0, ...container };
  if (!pinnedAspectRatios.length) {
    return { grid: fullRegion, stageRects: [] };
  }

  if (!hasGrid) {
    return { stage: fullRegion, stageRects: calculateStageRects(container, pinnedAspectRatios) };
  }

  if (split) {
    return calculateSplitRegions(container, pinnedAspectRatios, split.orientation, split.ratio);
  }

  const bottom = calculateSplitRegions(container, pinnedAspectRatios, 'bottom');
  const right = calculateSplitRegions(container, pinnedAspectRatios, 'right');
  const rowHeightDiff = right.rowHeight - bottom.rowHeight;
  if (Math.abs(rowHeightDiff) <= ROW_HEIGHT_EPSILON) {
    return right.gridArea > bottom.gridArea ? right : bottom;
  }

  return rowHeightDiff > 0 ? right : bottom;
}

function calculateSplitRegions(
  container: Size, pinnedAspectRatios: number[], orientation: VideoSplitOrientation, ratio?: number,
) {
  const isBottom = orientation === 'bottom';
  const totalExtent = isBottom ? container.height : container.width;
  const buildStageSize = (extent: number): Size => (
    isBottom ? { width: container.width, height: extent } : { width: extent, height: container.height }
  );

  let stageExtent: number;
  if (ratio !== undefined) {
    const maxGridExtent = Math.max(MIN_REGION_SIZE, totalExtent - REGION_GAP - MIN_REGION_SIZE);
    const gridExtent = Math.min(Math.max(ratio * totalExtent, MIN_REGION_SIZE), maxGridExtent);
    stageExtent = totalExtent - REGION_GAP - gridExtent;
  } else {
    const minGridExtent = Math.max(MIN_REGION_SIZE, totalExtent * MIN_GRID_SHARE);
    const maxStageExtent = Math.max(0, totalExtent - REGION_GAP - minGridExtent);
    const rects = calculateStageRects(buildStageSize(maxStageExtent), pinnedAspectRatios);
    // The stage shrinks to its content, leaving the rest to the grid
    stageExtent = isBottom
      ? Math.max(...rects.map((rect) => rect.y + rect.height)) - Math.min(...rects.map((rect) => rect.y))
      : Math.max(...rects.map((rect) => rect.x + rect.width)) - Math.min(...rects.map((rect) => rect.x));
  }
  stageExtent = Math.max(0, stageExtent);

  const stageSize = buildStageSize(stageExtent);
  const stage: GridRect = { x: 0, y: 0, ...stageSize };
  const gridOffset = stageExtent + REGION_GAP;
  const grid: GridRect = isBottom ? {
    x: 0, y: gridOffset, width: container.width, height: Math.max(0, container.height - gridOffset),
  } : {
    x: gridOffset, y: 0, width: Math.max(0, container.width - gridOffset), height: container.height,
  };
  const splitter: GridRect = isBottom ? {
    x: 0, y: stageExtent, width: container.width, height: REGION_GAP,
  } : {
    x: stageExtent, y: 0, width: REGION_GAP, height: container.height,
  };
  const stageRects = calculateStageRects(stageSize, pinnedAspectRatios);

  return {
    stage,
    grid,
    splitter,
    orientation,
    stageRects,
    rowHeight: Math.min(...stageRects.map((rect) => rect.height)),
    gridArea: grid.width * grid.height,
  };
}

// With the grid beside the pinned videos, they keep to the top of their region and the grid continues in the room
// left below them. With the grid below, they keep to the left and the grid continues to their right. The grid is
// wrapped only when all of its videos fit without scrolling, with none smaller than `minRowHeight`, and the wrap
// makes its smallest video at least as large as the plain grid does.
function calculateWrappedGrid(
  stage: GridRect,
  grid: GridRect,
  orientation: VideoSplitOrientation,
  stageRects: GridRect[],
  aspectRatios: number[],
  minRowHeight: number,
): WrappedGrid | undefined {
  if (!aspectRatios.length || !stageRects.length) return undefined;

  const isBottom = orientation === 'bottom';
  const contentStart = Math.min(...stageRects.map((rect) => (isBottom ? rect.x : rect.y)));
  const contentEnd = Math.max(...stageRects.map((rect) => (isBottom ? rect.x + rect.width : rect.y + rect.height)));
  const contentExtent = contentEnd - contentStart;
  const newStage: GridRect = isBottom
    ? { ...stage, width: contentExtent }
    : { ...stage, height: contentExtent };
  const room: GridRect = isBottom ? {
    x: contentExtent + REGION_GAP, y: stage.y, width: stage.width - contentExtent - REGION_GAP, height: stage.height,
  } : {
    x: stage.x, y: contentExtent + REGION_GAP, width: stage.width, height: stage.height - contentExtent - REGION_GAP,
  };
  if (room.width < MIN_REGION_SIZE || room.height < MIN_REGION_SIZE) return undefined;

  // The grid's own region takes the first videos, at least one so that it is not left empty, and the room next to
  // the pinned ones takes the rest
  const gridRects = calculateJustifiedRects(grid, aspectRatios, true);
  let best = { rects: gridRects, minHeight: calculateMinHeight(gridRects), area: sumRectAreas(gridRects) };
  let isWrapped = false;
  for (let splitIndex = aspectRatios.length - 1; splitIndex > 0; splitIndex--) {
    const rects = [
      ...offsetRects(calculateJustifiedRects(grid, aspectRatios.slice(0, splitIndex), true), grid),
      ...offsetRects(calculateJustifiedRects(room, aspectRatios.slice(splitIndex), true), room),
    ];
    const minHeight = calculateMinHeight(rects);
    if (minHeight + ROW_HEIGHT_EPSILON < minRowHeight) continue;

    const area = sumRectAreas(rects);
    const isLarger = minHeight > best.minHeight + ROW_HEIGHT_EPSILON
      || (Math.abs(minHeight - best.minHeight) <= ROW_HEIGHT_EPSILON && area > best.area);
    if (isLarger) {
      best = { rects, minHeight, area };
      isWrapped = true;
    }
  }

  if (!isWrapped) return undefined;

  return {
    stage: newStage,
    stageRects: stageRects.map((rect) => (isBottom
      ? { ...rect, x: rect.x - contentStart }
      : { ...rect, y: rect.y - contentStart })),
    grid: {
      x: 0, y: 0, width: grid.x + grid.width, height: grid.y + grid.height,
    },
    gridRects: best.rects,
  };
}

// Lays out the pinned videos in rows of the same height. When portrait videos are pinned along with wider ones,
// they become columns as tall as `PORTRAIT_ROW_SPAN` rows, unless that leaves much more of the container empty.
function calculateStageRects(container: Size, rawAspectRatios: number[]) {
  const rowRects = calculateJustifiedRects(container, rawAspectRatios, true);

  const aspectRatios = rawAspectRatios.map(clampAspectRatio);
  const portraitIndexes: number[] = [];
  const wideIndexes: number[] = [];
  aspectRatios.forEach((aspectRatio, i) => {
    (aspectRatio < MAX_PORTRAIT_ASPECT_RATIO ? portraitIndexes : wideIndexes).push(i);
  });
  if (!portraitIndexes.length || !wideIndexes.length) return rowRects;

  const columnRects = calculatePortraitColumnRects(container, aspectRatios, portraitIndexes, wideIndexes);
  const isPortraitTaller = columnRects[portraitIndexes[0]].height > rowRects[0].height + ROW_HEIGHT_EPSILON;
  const isAreaBigEnough = sumRectAreas(columnRects) >= sumRectAreas(rowRects) * MIN_PORTRAIT_COLUMNS_AREA_SCALE;

  return isPortraitTaller && isAreaBigEnough ? columnRects : rowRects;
}

// Portrait videos stand side by side as columns, the wider videos fill rows next to them. A column is as tall as
// `PORTRAIT_ROW_SPAN` rows, limited by the container height.
function calculatePortraitColumnRects(
  container: Size, aspectRatios: number[], portraitIndexes: number[], wideIndexes: number[],
) {
  const portraitAspectRatios = portraitIndexes.map((index) => aspectRatios[index]);
  const wideAspectRatios = wideIndexes.map((index) => aspectRatios[index]);
  const portraitAspectRatiosSum = sumAspectRatios(portraitAspectRatios);
  const maxWideAspectRatio = Math.max(...wideAspectRatios);

  const calculatePortraitHeight = (rowHeight: number) => Math.min(
    container.height,
    PORTRAIT_ROW_SPAN * rowHeight + (PORTRAIT_ROW_SPAN - 1) * PADDING_VERTICAL,
  );
  // Each column is followed by a gap, the last of them separating the columns from the rows
  const calculateRowsWidth = (rowHeight: number) => (
    container.width - portraitAspectRatiosSum * calculatePortraitHeight(rowHeight)
    - portraitIndexes.length * PADDING_HORIZONTAL
  );

  const maxRowHeight = Math.max(0, Math.min(container.height, container.width / maxWideAspectRatio));
  const rowHeight = findFitRowHeight(maxRowHeight, (height) => {
    const rowsWidth = calculateRowsWidth(height);
    return maxWideAspectRatio * height <= rowsWidth
      && checkIsFitting({ width: rowsWidth, height: container.height }, wideAspectRatios, height);
  });

  const portraitHeight = calculatePortraitHeight(rowHeight);
  const rowsWidth = calculateRowsWidth(rowHeight);
  const rows = splitIntoRows(wideAspectRatios, rowsWidth, rowHeight);
  const rowWidths = rows.map((row) => sumAspectRatios(row) * rowHeight + (row.length - 1) * PADDING_HORIZONTAL);
  const rowsContentWidth = Math.max(...rowWidths);
  const rowsHeight = rows.length * rowHeight + (rows.length - 1) * PADDING_VERTICAL;
  const contentWidth = container.width - rowsWidth + rowsContentWidth;

  const rects = new Array<GridRect>(aspectRatios.length);
  let x = Math.max(0, (container.width - contentWidth) / 2);
  portraitIndexes.forEach((index) => {
    const width = aspectRatios[index] * portraitHeight;
    rects[index] = {
      x, y: Math.max(0, (container.height - portraitHeight) / 2), width, height: portraitHeight,
    };
    x += width + PADDING_HORIZONTAL;
  });

  let y = Math.max(0, (container.height - rowsHeight) / 2);
  let wideIndex = 0;
  rows.forEach((row, i) => {
    let rowX = x + (rowsContentWidth - rowWidths[i]) / 2;
    row.forEach((aspectRatio) => {
      const width = aspectRatio * rowHeight;
      rects[wideIndexes[wideIndex]] = {
        x: rowX, y, width, height: rowHeight,
      };
      wideIndex++;
      rowX += width + PADDING_HORIZONTAL;
    });
    y += rowHeight + PADDING_VERTICAL;
  });

  return rects;
}

// Lays videos out in rows where each tile keeps its video's aspect ratio. Rows use the largest height
// that fits the container, or different heights when that shows more of the videos, see `calculateBalancedRows`.
// When the largest height is below `minRowHeight` and scrolling is allowed, rows fill the width instead
// and the layout grows taller than the container.
function calculateJustifiedRects(
  container: Size, rawAspectRatios: number[], noScroll?: boolean, minRowHeight = MIN_ROW_HEIGHT,
) {
  if (!rawAspectRatios.length) return [];

  const aspectRatios = rawAspectRatios.map(clampAspectRatio);
  const fitHeight = calculateFitRowHeight(container, aspectRatios);

  let rows: number[][];
  let rowHeights: number[];
  const minFitHeight = Math.min(minRowHeight, container.height);
  if (noScroll || fitHeight >= minFitHeight) {
    rows = splitIntoRows(aspectRatios, container.width, fitHeight);
    rowHeights = rows.map(() => fitHeight);

    const minBalancedHeight = Math.max(fitHeight * MIN_BALANCED_ROW_SCALE, noScroll ? 0 : minFitHeight);
    const balanced = calculateBalancedRows(container, aspectRatios, minBalancedHeight);
    if (balanced && balanced.area > calculateRowsArea(rows, rowHeights)) {
      rows = balanced.rows;
      rowHeights = balanced.rowHeights;
    }
  } else {
    // A row never grows taller than the container, so a thin strip always shows whole tiles
    const targetHeight = Math.min(minRowHeight, container.height);
    const maxRowHeight = Math.min(targetHeight * MAX_ROW_SCALE, container.height);
    rows = splitIntoRows(aspectRatios, container.width, targetHeight);
    rowHeights = [];
    rows.forEach((row, i) => {
      const fillHeight = (container.width - (row.length - 1) * PADDING_HORIZONTAL) / sumAspectRatios(row);
      const isLastRow = i === rows.length - 1;
      const maxHeight = isLastRow && i > 0 ? rowHeights[i - 1] : maxRowHeight;
      rowHeights.push(Math.max(0, Math.min(fillHeight, maxHeight)));
    });
  }

  const totalHeight = rowHeights.reduce((total, height) => total + height, 0)
    + (rows.length - 1) * PADDING_VERTICAL;

  const rects: GridRect[] = [];
  let y = Math.max(0, (container.height - totalHeight) / 2);
  rows.forEach((row, i) => {
    const height = rowHeights[i];
    const rowWidth = sumAspectRatios(row) * height + (row.length - 1) * PADDING_HORIZONTAL;
    let x = Math.max(0, (container.width - rowWidth) / 2);
    row.forEach((aspectRatio) => {
      const width = aspectRatio * height;
      rects.push({
        x, y, width, height,
      });
      x += width + PADDING_HORIZONTAL;
    });
    y += height + PADDING_VERTICAL;
  });

  return rects;
}

// Tries each number of rows with the videos spread evenly over them. Each row is as tall as filling the width
// makes it, and the tallest rows shrink until all of them fit the height. Returns the split that covers the most
// area with no row below `minHeight`.
function calculateBalancedRows(container: Size, aspectRatios: number[], minHeight: number) {
  let best: { rows: number[][]; rowHeights: number[]; area: number } | undefined;
  for (let rowsCount = 1; rowsCount <= aspectRatios.length; rowsCount++) {
    const rows = splitIntoBalancedRows(aspectRatios, rowsCount);
    const rowHeights = calculateBalancedRowHeights(container, rows);
    if (Math.min(...rowHeights) < minHeight) continue;

    const area = calculateRowsArea(rows, rowHeights);
    if (!best || area > best.area) {
      best = { rows, rowHeights, area };
    }
  }

  return best;
}

// Splits the videos in their order into at most `rowsCount` rows of about the same width
function splitIntoBalancedRows(aspectRatios: number[], rowsCount: number) {
  const targetRowSum = sumAspectRatios(aspectRatios) / rowsCount;
  const rows: number[][] = [];
  let row: number[] = [];
  let rowSum = 0;
  aspectRatios.forEach((aspectRatio) => {
    const isLastRow = rows.length === rowsCount - 1;
    const isCloserWithout = Math.abs(rowSum + aspectRatio - targetRowSum) > Math.abs(rowSum - targetRowSum);
    if (row.length && !isLastRow && isCloserWithout) {
      rows.push(row);
      row = [];
      rowSum = 0;
    }
    row.push(aspectRatio);
    rowSum += aspectRatio;
  });
  rows.push(row);

  return rows;
}

function calculateBalancedRowHeights(container: Size, rows: number[][]) {
  const fillHeights = rows.map((row) => (
    Math.max(0, (container.width - (row.length - 1) * PADDING_HORIZONTAL) / sumAspectRatios(row))
  ));
  const availableHeight = Math.max(0, container.height - (rows.length - 1) * PADDING_VERTICAL);

  // The rows taller than `maxHeight` are cut to it, with `maxHeight` chosen so that all rows fill the height
  const sortedHeights = [...fillHeights].sort((a, b) => a - b);
  let maxHeight = Infinity;
  let shorterRowsHeight = 0;
  for (let i = 0; i < sortedHeights.length; i++) {
    const remainingCount = sortedHeights.length - i;
    if (shorterRowsHeight + remainingCount * sortedHeights[i] >= availableHeight) {
      maxHeight = (availableHeight - shorterRowsHeight) / remainingCount;
      break;
    }
    shorterRowsHeight += sortedHeights[i];
  }

  return fillHeights.map((height) => Math.min(height, maxHeight));
}

function calculateRowsArea(rows: number[][], rowHeights: number[]) {
  return rows.reduce((total, row, i) => total + sumAspectRatios(row) * rowHeights[i] ** 2, 0);
}

function clampAspectRatio(aspectRatio: number) {
  return Math.min(Math.max(aspectRatio, MIN_ASPECT_RATIO), MAX_ASPECT_RATIO);
}

function calculateFitRowHeight(container: Size, aspectRatios: number[]) {
  // A single tile always fits the width at this height
  const maxHeight = Math.max(0, Math.min(container.height, container.width / Math.max(...aspectRatios)));

  return findFitRowHeight(maxHeight, (height) => checkIsFitting(container, aspectRatios, height));
}

// Searches for the largest row height up to `maxHeight` that still fits
function findFitRowHeight(maxHeight: number, checkIsHeightFitting: (rowHeight: number) => boolean) {
  if (checkIsHeightFitting(maxHeight)) return maxHeight;

  let fitHeight = 0;
  let tooBigHeight = maxHeight;
  for (let i = 0; i < FIT_SEARCH_ITERATIONS; i++) {
    const height = (fitHeight + tooBigHeight) / 2;
    if (checkIsHeightFitting(height)) {
      fitHeight = height;
    } else {
      tooBigHeight = height;
    }
  }

  return fitHeight;
}

function checkIsFitting(container: Size, aspectRatios: number[], rowHeight: number) {
  const rowsCount = splitIntoRows(aspectRatios, container.width, rowHeight).length;
  return rowsCount * rowHeight + (rowsCount - 1) * PADDING_VERTICAL <= container.height;
}

function splitIntoRows(aspectRatios: number[], containerWidth: number, rowHeight: number) {
  const rows: number[][] = [];
  let row: number[] = [];
  let rowWidth = 0;
  aspectRatios.forEach((aspectRatio) => {
    const width = aspectRatio * rowHeight;
    if (row.length && rowWidth + PADDING_HORIZONTAL + width > containerWidth) {
      rows.push(row);
      row = [];
      rowWidth = 0;
    }
    rowWidth += (row.length ? PADDING_HORIZONTAL : 0) + width;
    row.push(aspectRatio);
  });
  rows.push(row);

  return rows;
}

function sumAspectRatios(aspectRatios: number[]) {
  return aspectRatios.reduce((total, aspectRatio) => total + aspectRatio, 0);
}

function calculateMinHeight(rects: GridRect[]) {
  return Math.min(...rects.map((rect) => rect.height));
}

function offsetRects(rects: GridRect[], origin: GridRect) {
  return rects.map((rect) => ({ ...rect, x: rect.x + origin.x, y: rect.y + origin.y }));
}

function checkIsOverflowing(rects: GridRect[], height: number) {
  return rects.some((rect) => rect.y + rect.height > height + ROW_HEIGHT_EPSILON);
}

function sumRectAreas(rects: GridRect[]) {
  return rects.reduce((total, rect) => total + rect.width * rect.height, 0);
}
