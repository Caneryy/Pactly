import * as React from "react";
import { useMemo, useRef, useState } from "react";

import {
  applyRangeSelection,
  describeGridCell,
  gridGeometry,
  isBlocked,
  moveGridFocus,
  selectionAnnouncement,
  type GridDay,
  type GridNavKey,
} from "../lib/availabilityGrid";
import { formatSlotTime } from "../lib/time";

export interface AvailabilityGridProps {
  days: GridDay[];
  selectedSlots: ReadonlySet<number>;
  sessionSeconds: number;
  timeZone: string;
  onSelectionChange: (next: Set<number>) => void;
  helpId?: string;
}

const NAV_KEYS = new Set<GridNavKey>([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

/** Keyboard and pointer accessible availability grid (issue #362).
 *
 * - ARIA `grid`/`row`/`rowheader`/`gridcell` structure.
 * - Roving tabindex: only the active grid cell is in the tab order.
 * - Arrow keys, Home/End (Ctrl+Home/End for the whole grid) and
 *   PageUp/PageDown move focus.
 * - Shift+Arrow or Shift+click extends a range from the anchor cell;
 *   pointer dragging across cells also selects a range.
 * - Every cell's accessible name carries the shop-local date, time,
 *   timezone and state; selection changes are announced through a polite
 *   live region.
 */
export function AvailabilityGrid({
  days,
  selectedSlots,
  sessionSeconds,
  timeZone,
  onSelectionChange,
  helpId = "availability-grid-help",
}: AvailabilityGridProps) {
  const geometry = useMemo(() => gridGeometry(days), [days]);
  const [focusIndex, setFocusIndex] = useState(0);
  const [anchorIndex, setAnchorIndex] = useState(0);
  const [announcement, setAnnouncement] = useState("");
  const cellRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const dragging = useRef<{ anchor: number; mode: "add" | "remove" } | null>(null);
  const dragWasRange = useRef(false);

  const boundedFocus = geometry.cells.length === 0 ? 0 : Math.min(focusIndex, geometry.cells.length - 1);
  const indexByStart = useMemo(() => {
    const map = new Map<number, number>();
    geometry.cells.forEach((cell, index) => map.set(cell.startsAt, index));
    return map;
  }, [geometry]);

  function focusCell(index: number): void {
    if (geometry.cells.length === 0) return;
    const next = Math.min(Math.max(index, 0), geometry.cells.length - 1);
    setFocusIndex(next);
    cellRefs.current[next]?.focus();
  }

  function announceSelection(next: Set<number>, latest?: number): void {
    setAnnouncement(selectionAnnouncement(next.size, latest, timeZone));
  }

  function toggleSingle(cellIndex: number): void {
    const cell = geometry.cells[cellIndex];
    if (!cell) return;
    const next = new Set(selectedSlots);
    if (next.has(cell.startsAt)) {
      next.delete(cell.startsAt);
      announceSelection(next, cell.startsAt);
    } else if (isBlocked(cell.startsAt, next, sessionSeconds)) {
      setAnnouncement("That slot is unavailable because it overlaps another selected slot.");
      return;
    } else {
      next.add(cell.startsAt);
      announceSelection(next, cell.startsAt);
    }
    setAnchorIndex(cellIndex);
    onSelectionChange(next);
  }

  function selectRange(anchor: number, target: number, mode: "add" | "remove"): void {
    const next = applyRangeSelection(geometry, anchor, target, selectedSlots, sessionSeconds, mode);
    announceSelection(next, geometry.cells[target]?.startsAt);
    onSelectionChange(next);
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, cellIndex: number): void {
    const cell = geometry.cells[cellIndex];
    if (!cell) return;
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      if (event.shiftKey) {
        const anchor = anchorIndex;
        const selected = selectedSlots.has(geometry.cells[anchor]?.startsAt ?? cell.startsAt);
        selectRange(anchor, cellIndex, selected ? "remove" : "add");
      } else {
        toggleSingle(cellIndex);
      }
      return;
    }
    if (!NAV_KEYS.has(event.key as GridNavKey)) return;
    event.preventDefault();
    const key = event.key as GridNavKey;
    const nextIndex = moveGridFocus(geometry, cellIndex, key, event.ctrlKey || event.metaKey);
    if (event.shiftKey && key.startsWith("Arrow")) {
      const anchor = anchorIndex;
      const anchorSelected = selectedSlots.has(geometry.cells[anchor]?.startsAt ?? cell.startsAt);
      selectRange(anchor, nextIndex, anchorSelected ? "remove" : "add");
      focusCell(nextIndex);
      return;
    }
    setAnchorIndex(nextIndex);
    focusCell(nextIndex);
  }

  function handleCellPointerDown(event: React.MouseEvent<HTMLButtonElement>, cellIndex: number): void {
    const cell = geometry.cells[cellIndex];
    if (!cell) return;
    if (event.shiftKey) {
      event.preventDefault();
      const mode = selectedSlots.has(geometry.cells[anchorIndex]?.startsAt ?? cell.startsAt) ? "remove" : "add";
      selectRange(anchorIndex, cellIndex, mode);
      setFocusIndex(cellIndex);
      return;
    }
    // Left button starts a potential drag range; a plain click still toggles
    // the single cell in `onClick` when no drag moved off this cell.
    dragging.current = { anchor: cellIndex, mode: selectedSlots.has(cell.startsAt) ? "remove" : "add" };
    setAnchorIndex(cellIndex);
  }

  function handleCellPointerEnter(cellIndex: number): void {
    const drag = dragging.current;
    if (!drag || drag.anchor === cellIndex) return;
    selectRange(drag.anchor, cellIndex, drag.mode);
  }

  function endDrag(): void {
    dragging.current = null;
  }


  return (
    <div>
      <p id={helpId} className="availability-grid__help">
        Use the arrow keys to move between cells. Press Space or Enter to select a slot; hold Shift while moving or
        clicking, or drag across cells, to select a range.
      </p>
      <div
        role="grid"
        aria-label={`Availability grid in ${timeZone}`}
        aria-describedby={helpId}
        className="availability-grid"
        onMouseUp={endDrag}
        onMouseLeave={endDrag}
      >
        {days.map((day, rowIndex) => (
          <div className="availability-grid__day" role="row" key={`${day.dayLabel}-${rowIndex}`}>
            <div className="availability-grid__day-label" role="rowheader">
              {day.dayLabel}
            </div>
            <div className="availability-grid__cells" role="presentation">
              {day.cells.map((cell, colIndex) => {
                const cellIndex = indexByStart.get(cell);
                if (cellIndex === undefined) return null;
                const selected = selectedSlots.has(cell);
                const blocked = !selected && isBlocked(cell, selectedSlots, sessionSeconds);
                const state = selected ? "selected" : blocked ? "blocked" : "available";
                const isFocusable = cellIndex === boundedFocus;
                return (
                  <button
                    key={cell}
                    ref={(element) => {
                      cellRefs.current[cellIndex] = element;
                    }}
                    type="button"
                    role="gridcell"
                    className={`availability-cell tabular-nums${selected ? " availability-cell--selected" : ""}${
                      blocked ? " availability-cell--disabled" : ""
                    }`}
                    aria-label={describeGridCell(cell, timeZone, state)}
                    aria-selected={selected}
                    aria-disabled={blocked}
                    tabIndex={isFocusable ? 0 : -1}
                    onFocus={() => setFocusIndex(cellIndex)}
                    onKeyDown={(event) => handleKeyDown(event, cellIndex)}
                    onMouseDown={(event) => handleCellPointerDown(event, cellIndex)}
                    onMouseEnter={() => {
                      if (dragging.current && dragging.current.anchor !== cellIndex) {
                        dragWasRange.current = true;
                      }
                      handleCellPointerEnter(cellIndex);
                    }}
                    onClick={(event) => {
                      if (event.shiftKey) return;
                      if (dragWasRange.current) {
                        dragWasRange.current = false;
                        return;
                      }
                      toggleSingle(cellIndex);
                    }}
                  >
                    {formatSlotTime(cell, timeZone)}
                  </button>
                );
              })}
              {day.gapCells.map((cell) => (
                <span
                  key={`gap-${cell}`}
                  role="gridcell"
                  aria-disabled="true"
                  aria-label={describeGridCell(cell, timeZone, "blocked")}
                  className="availability-cell tabular-nums availability-cell--gap"
                >
                  {formatSlotTime(cell, timeZone)}
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div role="status" aria-live="polite" aria-atomic="true" className="availability-grid__announcement">
        {announcement}
      </div>
    </div>
  );
}
