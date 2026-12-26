import type { PublicStaff } from "../api/types";
import { ANY_STAFF } from "../lib/staff";

export interface StaffPickerProps {
  staff: readonly PublicStaff[];
  choice: string;
  onChoose: (choice: string) => void;
}

/** Issue #359: "Any available" plus one button per active member. Rendered
 * only when the shop has staff, so a one-person shop looks exactly as before. */
export function StaffPicker({ staff, choice, onChoose }: StaffPickerProps) {
  const options = [{ id: ANY_STAFF, displayName: "Any available", bio: "" }, ...staff];
  return (
    <fieldset className="staff-picker" style={{ border: 0, padding: 0, margin: "var(--space-6) 0 0" }}>
      <legend style={{ fontSize: "var(--text-18)", fontWeight: 600 }}>Who would you like to see?</legend>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-2)" }}>
        {options.map((option) => (
          <button
            key={option.id}
            type="button"
            className={option.id === choice ? "button-primary" : "button-secondary"}
            aria-pressed={option.id === choice}
            style={{ minHeight: 44 }}
            onClick={() => onChoose(option.id)}
          >
            {option.displayName}
          </button>
        ))}
      </div>
      {staff.filter((member) => member.id === choice && member.bio).map((member) => (
        <p key={member.id} className="muted" style={{ marginTop: "var(--space-2)" }}>
          {member.bio}
        </p>
      ))}
    </fieldset>
  );
}
