/**
 * Pure model and labelling helpers for the availability grid (issue #362).
 * Keeping the keyboard/range arithmetic here makes it testable without a
 * DOM while the component stays a thin rendering layer over it.
 */

export const GRID_DAYS = 14;
export const GRID_START_HOUR = 8;
export const GRID_END_HOUR = 20;
export const GRID_STEP_MINUTES = 15;

export interface GridDay {
  dayLabel: string;
  /** Accessible, full-length date label (e.g. "Monday, December 28, 2026"). */
  dayAriaLabel: string;
  cells: number[];
  /** The appointment buffer at the end of the day; shown, not selectable. */
  gapCells: number[];
}

export type GridCellState = "selected" | "blocked" | "available";

export function buildGridDays(now: number, timeZone?: string, bufferMinutes = 0): GridDay[] {
  const days: GridDay[] = [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  for (let day = 0; day < GRID_DAYS; day += 1) {
    const dayDate = new Date(today);
    dayDate.setDate(dayDate.getDate() + day);
    const cells: number[] = [];
    for (let minutes = GRID_START_HOUR * 60; minutes < GRID_END_HOUR * 60; minutes += GRID_STEP_MINUTES) {
      const cellDate = new Date(dayDate);
      cellDate.setMinutes(minutes);
      const startsAt = Math.floor(cellDate.getTime() / 1000);
      if (startsAt > now) {
        cells.push(startsAt);
      }
    }
    const gapCells: number[] = [];
    if (bufferMinutes > 0) {
      const gapCount = Math.ceil(bufferMinutes / GRID_STEP_MINUTES);
      const startIndex = Math.max(0, cells.length - gapCount);
      gapCells.push(...cells.slice(startIndex));
    }
    if (cells.length > 0 || gapCells.length > 0) {
      const opts: Intl.DateTimeFormatOptions = {
        weekday: "short",
        month: "short",
        day: "numeric",
        ...(timeZone ? { timeZone } : {}),
      };
      const fullOpts: Intl.DateTimeFormatOptions = {
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "numeric",
        ...(timeZone ? { timeZone } : {}),
      };
      days.push({
        dayLabel: dayDate.toLocaleDateString(undefined, opts),
        dayAriaLabel: dayDate.toLocaleDateString(undefined, fullOpts),
        cells,
        gapCells,
      });
    }
  }
  return days;
}

/** True when `cell` overlaps an already-selected start time within the
 * session length. A selected cell is never blocked by itself. */
export function isBlocked(cell: number, selected: ReadonlySet<number>, sessionSeconds: number): boolean {
  if (selected.has(cell)) {
    return false;
  }
  for (const startsAt of selected) {
    if (Math.abs(cell - startsAt) < sessionSeconds) {
      return true;
    }
  }
  return false;
}

/** Accessible name for one grid cell: shop-local date, time, zone and state. */
export function describeGridCell(
  startsAt: number,
  timeZone: string,
  state: GridCellState,
  extra?: { dayIndex?: number },
): string {
  const date = new Date(startsAt * 1000);
  const day = date.toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone,
  });
  const time = date.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  });
  const suffix = state === "selected" ? "selected" : state === "blocked" ? "unavailable" : "available";
  return `${day} at ${time} ${timeZone}, ${suffix}`;
}

export interface GridGeometry {
  /** Selectable cells in row-major order, each with its row and column. */
  cells: Array<{ startsAt: number; row: number; col: number }>;
  rows: number[][];
}

export function gridGeometry(days: GridDay[]): GridGeometry {
  const rows: number[][] = [];
  const cells: GridGeometry["cells"] = [];
  days.forEach((day, row) => {
    const rowCells: number[] = [];
    day.cells.forEach((startsAt, col) => {
      rowCells.push(startsAt);
      cells.push({ startsAt, row, col });
    });
    rows.push(rowCells);
  });
  return { cells, rows };
}

export type GridNavKey = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown" | "Home" | "End" | "PageUp" | "PageDown";

/** Computes the next focused cell index for a grid navigation key.
 * `current` is an index into `geometry.cells`; returns the same index when
 * movement is impossible. */
export function moveGridFocus(
  geometry: GridGeometry,
  current: number,
  key: GridNavKey,
  ctrlKey = false,
): number {
  if (geometry.cells.length === 0) return 0;
  const bounded = Math.min(Math.max(current, 0), geometry.cells.length - 1);
  const at = geometry.cells[bounded];
  if (!at) return 0;
  const indexAt = (row: number, col: number): number => {
    const rowCells = geometry.rows[row];
    if (!rowCells || rowCells.length === 0) return bounded;
    const target = rowCells[Math.min(Math.max(col, 0), rowCells.length - 1)];
    return geometry.cells.findIndex((entry) => entry.startsAt === target);
  };
  switch (key) {
    case "ArrowLeft":
      return indexAt(at.row, at.col - 1);
    case "ArrowRight":
      return indexAt(at.row, at.col + 1);
    case "ArrowUp":
      for (let row = at.row - 1; row >= 0; row -= 1) {
        if ((geometry.rows[row]?.length ?? 0) > 0) return indexAt(row, at.col);
      }
      return bounded;
    case "ArrowDown":
      for (let row = at.row + 1; row < geometry.rows.length; row += 1) {
        if ((geometry.rows[row]?.length ?? 0) > 0) return indexAt(row, at.col);
      }
      return bounded;
    case "Home":
      return ctrlKey ? indexAt(0, 0) : indexAt(at.row, 0);
    case "End":
      return ctrlKey ? indexAt(geometry.rows.length - 1, Number.MAX_SAFE_INTEGER) : indexAt(at.row, Number.MAX_SAFE_INTEGER);
    case "PageUp": {
      const row = Math.max(0, at.row - 7);
      return indexAt(row, at.col);
    }
    case "PageDown": {
      const row = Math.min(geometry.rows.length - 1, at.row + 7);
      return indexAt(row, at.col);
    }
    default:
      return bounded;
  }
}

/** Selects or deselects every cell between two indices (inclusive), in
 * row-major grid order. `mode` is chosen from whether the anchor was
 * selected when the range started. */
export function applyRangeSelection(
  geometry: GridGeometry,
  anchorIndex: number,
  targetIndex: number,
  selected: ReadonlySet<number>,
  sessionSeconds: number,
  mode: "add" | "remove",
): Set<number> {
  const next = new Set(selected);
  const start = Math.min(anchorIndex, targetIndex);
  const end = Math.max(anchorIndex, targetIndex);
  for (let i = start; i <= end; i += 1) {
    const cell = geometry.cells[i];
    if (!cell) continue;
    if (mode === "remove") {
      next.delete(cell.startsAt);
    } else if (!next.has(cell.startsAt) && !isBlocked(cell.startsAt, next, sessionSeconds)) {
      next.add(cell.startsAt);
    }
  }
  return next;
}

export function selectionAnnouncement(selectedCount: number, latest?: number, timeZone?: string): string {
  if (latest !== undefined && timeZone) {
    const date = new Date(latest * 1000);
    const day = date.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone });
    const time = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone });
    return `${day} at ${time} (${timeZone}). ${selectedCount} ${selectedCount === 1 ? "slot" : "slots"} selected.`;
  }
  return `${selectedCount} ${selectedCount === 1 ? "slot" : "slots"} selected.`;
}
