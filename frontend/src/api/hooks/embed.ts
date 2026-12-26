import { apiDelete, apiGet, apiPost } from "../client";
import type { Session } from "../../wallet";

// Issue #360: the origins a shop lets frame its booking widget.
export interface EmbedOriginsResponse {
  origins: string[];
  providerId?: string;
}

export function getEmbedOrigins(session: Session): Promise<EmbedOriginsResponse> {
  return apiGet<EmbedOriginsResponse>("/me/provider/embed-origins", session.token);
}

export function addEmbedOrigin(origin: string, session: Session): Promise<EmbedOriginsResponse> {
  return apiPost<EmbedOriginsResponse>("/me/provider/embed-origins", { origin }, session.token);
}

export function removeEmbedOrigin(origin: string, session: Session): Promise<EmbedOriginsResponse> {
  return apiDelete<EmbedOriginsResponse>(`/me/provider/embed-origins?origin=${encodeURIComponent(origin)}`, session.token);
}
