export const NOTIFICATION_KINDS = [
  "deposit_locked",
  "approval_needed",
  "released",
  "dispute_opened",
  "dispute_resolved",
  "reminder",
  "hold_about_to_end",
  "slot_offered",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface NotificationPayload {
  bookingId: string;
  kind: NotificationKind;
  /** Identifiers and state only. Never amounts, wallet secrets, tokens or
   * the other party's contact details. */
  state?: string;
  action?: string;
}

export interface DeliveryNotification {
  id: string;
  kind: NotificationKind;
  bookingId: string;
  recipientWallet: string;
  recipientAddress: string | null;
  payload: NotificationPayload;
}

export interface NotificationTransport {
  readonly name: string;
  deliver(notification: DeliveryNotification): Promise<void>;
}
