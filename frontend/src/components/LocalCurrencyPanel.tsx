import { useState } from "react";

import { ApiError } from "../api/client";
import type { LocalDepositView } from "../api/types";
import { TryAmount } from "./TryAmount";
import { useTryRate } from "../api/hooks";
import { Sep12IdentityForm } from "../lib/sep12Identity";

export interface LocalCurrencyPanelProps {
  deposit: LocalDepositView;
  /** Integer string, USDC smallest units (AD-7) -- the deposit the transfer
   * has to cover, shown in TRY beside the bank details. */
  amount: string;
  busy: boolean;
  onSimulate: () => void;
  /** After a failed transfer: open a fresh one. */
  onRetry: () => void;
  /** Submits SEP-12 identity fields and, once approved, resumes the deposit. */
  onSubmitIdentity: (fields: Record<string, string>) => Promise<void>;
  /** Issue #254: reopen the anchor's SEP-24 page if the popup was blocked
   * or closed before the transfer finished. */
  onOpenInteractive?: () => void;
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <dt>{label}</dt>
      <dd>
        <span className="tabular-nums">{value}</span>
        <button
          type="button"
          className="copy-chip"
          onClick={() => {
            void navigator.clipboard.writeText(value).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </dd>
    </>
  );
}

/**
 * Story 2.4 + Issue #258: bank details, waiting copy, and the sandbox-only
 * confirm action. The bank transfer is the only way to pay the deposit
 * (2026-09 pivot), so this panel never offers another rail. SEP vocabulary
 * never appears (NFR9); neither does the escrow asset. When the anchor
 * needs identity information first, shows a generated form instead.
 */
export function LocalCurrencyPanel({
  deposit,
  amount,
  busy,
  onSimulate,
  onRetry,
  onSubmitIdentity,
  onOpenInteractive,
}: LocalCurrencyPanelProps) {
  const { bankDetails, needsIdentity, fields, existing } = deposit;
  const interactive = deposit.rail === "sep24";
  const { currency, isFallback } = useTryRate();
  const currencyLabel = isFallback ? "local currency" : currency;

  // When the anchor needs identity information, show the generated form
  // instead of bank details. Once the fields are approved, the deposit
  // opens automatically and the panel switches back to bank details.
  if (needsIdentity && fields) {
    return (
      <div className="local-deposit">
        <p className="local-deposit__status" aria-live="polite">
          {deposit.statusLabel}
        </p>
        <Sep12IdentityForm
          fields={fields}
          existing={existing ?? {}}
          disabled={busy}
          onSave={onSubmitIdentity}
        />
      </div>
    );
  }

  return (
    <div className="local-deposit">
      <p className="local-deposit__status" aria-live="polite">
        {deposit.statusLabel}
        {deposit.stale ? " · last known status" : ""}
      </p>
      <dl className="local-deposit__details">
        <dt>Amount</dt>
        <dd>
          <TryAmount amount={amount} />
        </dd>
        {!interactive && bankDetails.organization && (
          <>
            <dt>Bank</dt>
            <dd>{bankDetails.organization}</dd>
          </>
        )}
        {!interactive && bankDetails.iban && <CopyRow label="IBAN" value={bankDetails.iban} />}
        {!interactive && bankDetails.reference && <CopyRow label="Reference" value={bankDetails.reference} />}
      </dl>
      {deposit.status === "failed" && (
        <p className="local-deposit__reason" role="alert">
          {deposit.reason ?? "The transfer did not go through. Nothing was taken -- try again."}
        </p>
      )}
      {deposit.status === "waiting" && interactive && (
        <p className="local-deposit__how">
          Finish the payment on the anchor's page. This screen updates when you are done.
        </p>
      )}
      {deposit.status === "waiting" && !interactive && (
        <p className="local-deposit__how">This is a sandbox bank. Confirm the {currencyLabel} send below — no real transfer is made.</p>
      )}
      {interactive && deposit.interactiveUrl && deposit.status === "waiting" && onOpenInteractive && (
        <button type="button" className="button-primary" disabled={busy} onClick={onOpenInteractive}>
          Open the anchor's page
        </button>
      )}
      {deposit.status === "paying" && (
        <p className="local-deposit__how">Your transfer is in. Pactly is confirming it — this usually takes a moment.</p>
      )}
      {deposit.sandbox && deposit.status === "waiting" && !interactive && (
        <button type="button" className="button-primary" disabled={busy} onClick={onSimulate}>
          {busy ? "Confirming…" : `Confirm ${currencyLabel} sent`}
        </button>
      )}
      {deposit.status === "failed" && (
        <button type="button" className="button-ghost" disabled={busy} onClick={onRetry}>
          {busy ? "Opening the transfer…" : "Try the transfer again"}
        </button>
      )}
    </div>
  );
}

export function localDepositErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "AMOUNT_OUT_OF_RANGE") {
      const details = error.details as { min?: string; max?: string; currency?: string } | undefined;
      if (details?.min && details.max && details.currency) {
        return `This deposit is outside the ${details.min}–${details.max} ${details.currency} range a bank transfer can carry.`;
      }
      return error.message;
    }
    if (error.code === "HOLD_EXPIRED") {
      return "This hold has expired. The slot may already be taken again.";
    }
    if (error.status === 401) {
      return "unauthorized";
    }
    return error.message;
  }
  return "Connection dropped. Your deposit is untouched.";
}
