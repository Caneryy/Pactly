import { useEffect, useState } from "react";

import { ApiError } from "../api/client";
import { addEmbedOrigin, getEmbedOrigins, removeEmbedOrigin } from "../api/hooks";
import { embedSnippet, originProblem } from "../lib/embedSnippet";
import type { Session } from "../wallet";

export interface EmbedSettingsViewProps {
  providerId: string;
  shopName: string;
  siteOrigin: string;
  origins: string[];
  error?: string;
  busy?: boolean;
  onAdd: (origin: string) => void;
  onRemove: (origin: string) => void;
  onCopy?: (text: string) => void;
}

/** Presentational half (testable): the allowed-origins list, the snippet, and
 * a preview that only appears once at least one origin is listed (a shop
 * with none gets a frame that refuses to render). */
export function EmbedSettingsView({ providerId, shopName, siteOrigin, origins, error, busy, onAdd, onRemove, onCopy }: EmbedSettingsViewProps) {
  const [draft, setDraft] = useState("");
  const [local, setLocal] = useState<string | undefined>();
  const snippet = embedSnippet(siteOrigin, providerId, shopName);

  function submit(event: { preventDefault: () => void }): void {
    event.preventDefault();
    const problem = originProblem(draft, siteOrigin.startsWith("http://"));
    setLocal(problem);
    if (!problem) {
      onAdd(draft.trim());
      setDraft("");
    }
  }

  return (
    <section aria-labelledby="embed-heading" className="embed-settings">
      <h2 id="embed-heading">Booking widget for your website</h2>
      <p>
        Show your open times on your own site. Only the addresses listed here can display it; a visitor who picks a time
        continues on Pactly in a new tab.
      </p>
      <form onSubmit={submit}>
        <label htmlFor="embed-origin">Site address</label>
        <input id="embed-origin" value={draft} placeholder="https://example.com" onChange={(event) => setDraft(event.target.value)} />
        <button type="submit" className="button-secondary" disabled={busy}>
          Add address
        </button>
      </form>
      {(local || error) && <p role="alert">{local ?? error}</p>}
      {origins.length === 0 ? (
        <p>No addresses yet, so the widget will not display anywhere.</p>
      ) : (
        <ul>
          {origins.map((origin) => (
            <li key={origin}>
              <span>{origin}</span>{" "}
              <button type="button" className="button-ghost" onClick={() => onRemove(origin)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <h3>Snippet</h3>
      <pre style={{ whiteSpace: "pre-wrap" }}>{snippet}</pre>
      <button type="button" className="button-secondary" onClick={() => onCopy?.(snippet)}>
        Copy snippet
      </button>
      {origins.length > 0 && (
        <>
          <h3>Preview</h3>
          <iframe title="Widget preview" src={`/embed/${encodeURIComponent(providerId)}`} width="100%" height="320" style={{ border: 0, maxWidth: 640 }} />
        </>
      )}
    </section>
  );
}

export function EmbedSettings({ session, shopName }: { session: Session; shopName: string }) {
  const [origins, setOrigins] = useState<string[]>([]);
  const [providerId, setProviderId] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getEmbedOrigins(session)
      .then((result) => {
        setOrigins(result.origins);
        setProviderId(result.providerId);
      })
      .catch(() => setError("Could not load your widget settings."));
  }, [session]);

  async function run(action: () => Promise<{ origins: string[] }>): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      setOrigins((await action()).origins);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : "That did not work. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!providerId) return error ? <p role="alert">{error}</p> : null;
  return (
    <EmbedSettingsView
      providerId={providerId}
      shopName={shopName}
      siteOrigin={window.location.origin}
      origins={origins}
      error={error}
      busy={busy}
      onAdd={(origin) => void run(() => addEmbedOrigin(origin, session))}
      onRemove={(origin) => void run(() => removeEmbedOrigin(origin, session))}
      onCopy={(text) => void navigator.clipboard?.writeText(text)}
    />
  );
}
