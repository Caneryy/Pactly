import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { apiGet, apiPatch, apiPost, apiPut } from "../client";
import type { OwnStaff } from "../types";
import type { Session } from "../../wallet";

/** Issue #359: the shop owner's staff list. */
const OWN_STAFF_KEY = (wallet: string | undefined) => ["own-staff", wallet] as const;

export function useOwnStaff(session: Session | undefined) {
  return useQuery({
    queryKey: OWN_STAFF_KEY(session?.walletAddress),
    queryFn: () => apiGet<{ staff: OwnStaff[] }>("/me/provider/staff", session?.token),
    enabled: Boolean(session),
    retry: false,
  });
}

export interface StaffInput {
  displayName?: string;
  bio?: string;
  walletAddress?: string | null;
  bufferMinutes?: number | null;
  minimumNoticeMinutes?: number | null;
  isActive?: boolean;
}

export function useStaffMutations(session: Session | undefined) {
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: OWN_STAFF_KEY(session?.walletAddress) });
  return {
    create: useMutation({
      mutationFn: (input: StaffInput) => apiPost<{ staff: OwnStaff }>("/me/provider/staff", input, session?.token),
      onSuccess: refresh,
    }),
    update: useMutation({
      mutationFn: ({ id, ...input }: StaffInput & { id: string }) =>
        apiPatch<{ staff: OwnStaff; futureBookingsKept: number }>(`/me/provider/staff/${id}`, input, session?.token),
      onSuccess: refresh,
    }),
    setSlots: useMutation({
      mutationFn: ({ id, slots }: { id: string; slots: number[] }) =>
        apiPut<{ staff: OwnStaff }>(`/me/provider/staff/${id}/availability`, { slots }, session?.token),
      onSuccess: refresh,
    }),
  };
}
