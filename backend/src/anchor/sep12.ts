/**
 * Story 2.4 + Issue #258: the anchor's SEP-12 customer endpoint.
 *
 * The SEP-12 flow is:
 *   1. `GET /customer?account=<wallet>` returns the customer's KYC status
 *      (`PENDING` | `ACCEPTED` | `NEEDS_INFO` | `PROCESSING` | `REJECTED`)
 *      plus, when `NEEDS_INFO`, the required field metadata (`id`, `type`,
 *      `description`, `required`, `minLength`, `maxLength`, `options`) and
 *      any already-provided field values.
 *   2. `PUT /customer` submits field values (`text`, `date`, `choice`) or
 *      streams binary uploads directly to the anchor -- Pactly never sees
 *      or stores binary upload content, only the resulting status and
 *      timestamp.
 *
 * A real anchor that later asks for fields surfaces those fields here;
 * this backend never invents KYC values -- it collects them from the
 * client through generated forms and passes them straight through.
 */
import { config } from "../config.js";
import {
  AnchorKycError,
  AnchorUnavailableError,
  Sep12FieldValidationError,
  Sep12NeedsInfoError,
} from "./errors.js";
import {
  anchorReasonFromResponse,
  defaultAnchorFetch,
  tryReadJson,
  type AnchorFetchLike,
} from "./http.js";
import { discoverAnchorSepEndpoints } from "./stellar-toml.js";

const ACCEPTED = "ACCEPTED";
const NEEDS_INFO = "NEEDS_INFO";
const PROCESSING = "PROCESSING";
const REJECTED = "REJECTED";

/** Field ids that the anchor's PUT body reserves for its own envelope. A
 * caller may never supply these as SEP-12 field names. */
const RESERVED_FIELD_NAMES = new Set(["account", "memo", "id", "type"]);
/** Conservative field-name shape; an unknown or malformed name is refused. */
const FIELD_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
/** Absolute cap on a single submitted value, even when the anchor's own
 * metadata omits maxLength. */
const MAX_FIELD_VALUE_LENGTH = 1024;

export type Sep12FieldType = "text" | "date" | "choice" | "binary";

export interface Sep12Field {
  /** Field id -- used as the key when submitting values. */
  id: string;
  /** `text` | `date` | `choice` | `binary`. Binary fields are streamed by
   * the frontend directly to the anchor; Pactly never receives or stores
   * their bytes. */
  type: Sep12FieldType;
  /** Human-readable label shown on the generated form. */
  description: string;
  /** Whether the field must be filled before the anchor will approve. */
  required: boolean;
  /** Minimum length (text) / earliest date (date) / minimum selection
   * count (choice), when the anchor declares one. */
  minLength?: number;
  /** Maximum length (text) / latest date (date) / maximum selection count
   * (choice), when the anchor declares one. */
  maxLength?: number;
  /** Allowed values for `choice` fields. */
  options?: string[];
}

/** The anchor's SEP-12 customer status for one wallet account. */
export interface CustomerStatus {
  status: "PENDING" | "ACCEPTED" | "NEEDS_INFO" | "PROCESSING" | "REJECTED";
  /** Fields the anchor still needs (empty when ACCEPTED). */
  fields: Sep12Field[];
  /** Field values already on file with the anchor. */
  existing: Record<string, unknown>;
}

export interface ReadCustomerParams {
  token: string;
  account: string;
}

export interface SubmitCustomerFieldsParams {
  token: string;
  account: string;
  /** Field id → submitted value (text/date/choice). Binary fields are
   * uploaded by the frontend directly to the anchor and are not part of
   * this payload. */
  fields: Record<string, string>;
}

export interface EnsureSep12ApprovedParams {
  token: string;
  account: string;
}

export interface EnsureSep12ApprovedOptions {
  fetchImpl?: AnchorFetchLike;
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function readCustomerRaw(
  kycServer: string,
  account: string,
  token: string,
  fetchImpl: AnchorFetchLike,
): Promise<{ status: number; body: unknown }> {
  const url = new URL(`${kycServer.replace(/\/$/, "")}/customer`);
  url.searchParams.set("account", account);
  let response: Pick<Response, "ok" | "status" | "json" | "text">;
  try {
    response = await fetchImpl(url.toString(), { method: "GET", headers: bearer(token) });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not reach ${config.anchorHomeDomain}'s SEP-12 endpoint: ${reason}`);
  }
  return { status: response.status, body: await tryReadJson(response) };
}

function statusOf(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const status = (body as { status?: unknown }).status;
  return typeof status === "string" ? status.toUpperCase() : undefined;
}

function parseFields(body: unknown): { fields: Sep12Field[]; existing: Record<string, unknown> } {
  if (typeof body !== "object" || body === null) {
    return { fields: [], existing: {} };
  }
  const record = body as Record<string, unknown>;
  const rawFields = record.fields;
  const fields: Sep12Field[] = Array.isArray(rawFields)
    ? rawFields
        .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
        .map((entry) => ({
          id: typeof entry.id === "string" ? entry.id : "",
          type: (() => {
            const t = (entry as Record<string, unknown>).type;
            return typeof t === "string" && /^(text|date|choice|binary)$/.test(t) ? (t as Sep12FieldType) : "text";
          })(),
          description:
            typeof (entry as Record<string, unknown>).description === "string"
              ? ((entry as Record<string, unknown>).description as string)
              : "",
          required:
            typeof (entry as Record<string, unknown>).required === "boolean"
              ? ((entry as Record<string, unknown>).required as boolean)
              : true,
          minLength:
            typeof (entry as Record<string, unknown>).min_length === "number"
              ? ((entry as Record<string, unknown>).min_length as number)
              : typeof (entry as Record<string, unknown>).minlength === "number"
              ? ((entry as Record<string, unknown>).minlength as number)
              : undefined,
          maxLength:
            typeof (entry as Record<string, unknown>).max_length === "number"
              ? ((entry as Record<string, unknown>).max_length as number)
              : typeof (entry as Record<string, unknown>).maxlength === "number"
              ? ((entry as Record<string, unknown>).maxlength as number)
              : undefined,
          options:
            Array.isArray((entry as Record<string, unknown>).options)
              ? ((entry as Record<string, unknown>).options as unknown[]).filter(
                  (o): o is string => typeof o === "string",
                )
              : undefined,
        }))
    : [];
  const existing = typeof record.existing === "object" && record.existing !== null
    ? (record.existing as Record<string, unknown>)
    : {};
  return { fields, existing };
}

/**
 * Reads the anchor's SEP-12 customer status for one wallet account,
 * including the required field metadata and any values already on file.
 */
export async function readCustomer(
  params: ReadCustomerParams,
  options: EnsureSep12ApprovedOptions = {},
): Promise<CustomerStatus> {
  const fetchImpl = options.fetchImpl ?? defaultAnchorFetch;
  let endpoints;
  try {
    endpoints = await discoverAnchorSepEndpoints(config.anchorHomeDomain, fetchImpl);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not resolve ${config.anchorHomeDomain}'s SEP-12 support: ${reason}`);
  }
  if (!endpoints.kycServer) {
    throw new AnchorUnavailableError(`${config.anchorHomeDomain}'s stellar.toml does not declare KYC_SERVER`);
  }
  const kycServer = endpoints.kycServer.replace(/\/$/, "");

  const existing = await readCustomerRaw(kycServer, params.account, params.token, fetchImpl);
  if (existing.status >= 300) {
    const reason = existing.body && typeof existing.body === "object" && "error" in existing.body
      ? String((existing.body as { error?: unknown }).error)
      : undefined;
    throw new AnchorKycError(
      `${config.anchorHomeDomain} refused SEP-12 customer lookup (HTTP ${existing.status})${reason ? `: ${reason}` : ""}`,
    );
  }
  const { fields, existing: existingFields } = parseFields(existing.body);
  return { status: (statusOf(existing.body) ?? "PENDING") as CustomerStatus["status"], fields, existing: existingFields };
}

/**
 * Submits SEP-12 customer field values to the anchor. Text, date and
 * choice values are sent in the request body; binary uploads are
 * streamed by the frontend directly to the anchor and are never part of
 * this call. Returns once the anchor has accepted the values.
 */
export async function submitCustomerFields(
  params: SubmitCustomerFieldsParams,
  options: EnsureSep12ApprovedOptions = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? defaultAnchorFetch;
  let endpoints;
  try {
    endpoints = await discoverAnchorSepEndpoints(config.anchorHomeDomain, fetchImpl);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not resolve ${config.anchorHomeDomain}'s SEP-12 support: ${reason}`);
  }
  if (!endpoints.kycServer) {
    throw new AnchorUnavailableError(`${config.anchorHomeDomain}'s stellar.toml does not declare KYC_SERVER`);
  }
  const kycServer = endpoints.kycServer.replace(/\/$/, "");

  if (typeof params.fields !== "object" || params.fields === null || Array.isArray(params.fields)) {
    throw new Sep12FieldValidationError("Identity fields must be an object of field names to values.");
  }

  // Build the allow-list from the fields the anchor actually asked for;
  // any other name, reserved envelope key, or binary field is refused
  // before anything is forwarded.
  const existing = await readCustomerRaw(kycServer, params.account, params.token, fetchImpl);
  if (existing.status >= 300) {
    const reason = existing.body && typeof existing.body === "object" && "error" in existing.body
      ? String((existing.body as { error?: unknown }).error)
      : undefined;
    throw new AnchorKycError(
      `${config.anchorHomeDomain} refused SEP-12 customer lookup (HTTP ${existing.status})${reason ? `: ${reason}` : ""}`,
    );
  }
  const { fields: requestedFields } = parseFields(existing.body);
  const requestedById = new Map(requestedFields.map((field) => [field.id, field]));

  const sanitized: Record<string, string> = {};
  for (const [name, value] of Object.entries(params.fields)) {
    if (!FIELD_NAME_PATTERN.test(name) || RESERVED_FIELD_NAMES.has(name)) {
      throw new Sep12FieldValidationError(`Identity field "${name}" is not allowed.`);
    }
    const field = requestedById.get(name);
    if (!field) {
      throw new Sep12FieldValidationError(`Identity field "${name}" was not requested by the anchor.`);
    }
    if (field.type === "binary") {
      throw new Sep12FieldValidationError(`Identity field "${name}" must be uploaded directly to the anchor.`);
    }
    if (typeof value !== "string") {
      throw new Sep12FieldValidationError(`Identity field "${name}" must be text.`);
    }
    if (field.type === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new Sep12FieldValidationError(`Identity field "${name}" must be a date in YYYY-MM-DD form.`);
    }
    if (field.type === "choice" && field.options && !field.options.includes(value)) {
      throw new Sep12FieldValidationError(`Identity field "${name}" must be one of the offered options.`);
    }
    if (typeof field.minLength === "number" && value.length < field.minLength) {
      throw new Sep12FieldValidationError(`Identity field "${name}" is shorter than the anchor allows.`);
    }
    if (typeof field.maxLength === "number" && value.length > field.maxLength) {
      throw new Sep12FieldValidationError(`Identity field "${name}" is longer than the anchor allows.`);
    }
    if (value.length > MAX_FIELD_VALUE_LENGTH) {
      throw new Sep12FieldValidationError(`Identity field "${name}" is too long.`);
    }
    sanitized[name] = value;
  }

  // Never spread the raw request fields after `account`: build the PUT body
  // explicitly from the allow-listed values so account/memo/id/type cannot
  // be overwritten.
  const putBody: Record<string, string> = { account: params.account };
  for (const [name, value] of Object.entries(sanitized)) {
    putBody[name] = value;
  }

  let response: Pick<Response, "ok" | "status" | "json" | "text">;
  try {
    response = await fetchImpl(`${kycServer}/customer`, {
      method: "PUT",
      headers: { ...bearer(params.token), "content-type": "application/json" },
      body: JSON.stringify(putBody),
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not reach ${config.anchorHomeDomain}'s SEP-12 endpoint: ${reason}`);
  }
  if (!response.ok) {
    const reason = await anchorReasonFromResponse(response);
    throw new AnchorKycError(
      `${config.anchorHomeDomain} refused SEP-12 customer update (HTTP ${response.status})${reason ? `: ${reason}` : ""}`,
    );
  }
}

/**
 * Ensures the wallet is ACCEPTED with the anchor.
 *
 * - `ACCEPTED` → returns.
 * - `NEEDS_INFO` → throws {@link Sep12NeedsInfoError} carrying the fields
 *   the client must fill, so the caller can present a generated form.
 * - `PROCESSING` → throws {@link AnchorKycError} (not approved yet).
 * - `REJECTED` → throws {@link AnchorKycError}.
 * - Anything else → attempts a minimal `{ account }` PUT (the mock's own
 *   auto-approve path), then re-checks and throws unless the anchor now
 *   reports ACCEPTED.
 */
export async function ensureSep12Approved(
  params: EnsureSep12ApprovedParams,
  options: EnsureSep12ApprovedOptions = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? defaultAnchorFetch;
  let endpoints;
  try {
    endpoints = await discoverAnchorSepEndpoints(config.anchorHomeDomain, fetchImpl);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not resolve ${config.anchorHomeDomain}'s SEP-12 support: ${reason}`);
  }
  if (!endpoints.kycServer) {
    throw new AnchorUnavailableError(`${config.anchorHomeDomain}'s stellar.toml does not declare KYC_SERVER`);
  }
  const kycServer = endpoints.kycServer.replace(/\/$/, "");

  const existing = await readCustomerRaw(kycServer, params.account, params.token, fetchImpl);
  if (existing.status >= 300) {
    const reason = await anchorReasonFromResponse(
      { text: async () => "" } as Pick<Response, "text">,
    );
    throw new AnchorKycError(
      `${config.anchorHomeDomain} refused SEP-12 customer lookup (HTTP ${existing.status})${reason ? `: ${reason}` : ""}`,
    );
  }
  const status = statusOf(existing.body);
  if (status === ACCEPTED) {
    return;
  }
  if (status === NEEDS_INFO) {
    const { fields, existing: existingFields } = parseFields(existing.body);
    throw new Sep12NeedsInfoError(fields, existingFields);
  }
  if (status === PROCESSING) {
    throw new AnchorKycError(`${config.anchorHomeDomain} is still processing SEP-12 for this wallet.`);
  }
  if (status === REJECTED) {
    throw new AnchorKycError(`${config.anchorHomeDomain} rejected this wallet for SEP-12.`);
  }

  // No customer record yet (or unknown status): attempt the minimal account
  // registration the mock auto-approves, then re-check.
  let putResponse: Pick<Response, "ok" | "status" | "json" | "text">;
  try {
    putResponse = await fetchImpl(`${kycServer}/customer`, {
      method: "PUT",
      headers: { ...bearer(params.token), "content-type": "application/json" },
      body: JSON.stringify({ account: params.account }),
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not reach ${config.anchorHomeDomain}'s SEP-12 endpoint: ${reason}`);
  }
  if (!putResponse.ok) {
    const reason = await anchorReasonFromResponse(putResponse);
    throw new AnchorKycError(
      `${config.anchorHomeDomain} refused SEP-12 (HTTP ${putResponse.status})${reason ? `: ${reason}` : ""}`,
    );
  }

  const after = await readCustomerRaw(kycServer, params.account, params.token, fetchImpl);
  const afterStatus = statusOf(after.body);
  if (afterStatus === ACCEPTED) {
    return;
  }
  if (afterStatus === NEEDS_INFO) {
    const { fields, existing: existingFields } = parseFields(after.body);
    throw new Sep12NeedsInfoError(fields, existingFields);
  }
  if (afterStatus === PROCESSING) {
    throw new AnchorKycError(`${config.anchorHomeDomain} is still processing SEP-12 for this wallet.`);
  }
  throw new AnchorKycError(
    `${config.anchorHomeDomain} did not approve this wallet for a local-currency transfer${afterStatus ? ` (status ${afterStatus})` : ""}.`,
  );
}
