/**
 * Typed application errors for every way a contract call can fail, and the
 * translation from the escrow contract's own error catalogue
 * (`contracts/escrow/src/error.rs`) into one of them. This is the piece
 * AD-8 exists for: a caller of `client.ts` never sees a raw Soroban host
 * error string or numeric code, only one of these.
 */

/** `ESCROW_CONTRACT_ID` is empty -- the contract is not deployed yet, or
 * the deploy step's output was never pasted into `.env`. Refused before any
 * network access, per this story's own constraint. */
export class ChainConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChainConfigError";
  }
}

/** One source for the complete off-chain contract error mirror. */
export const CONTRACT_ERRORS = [
  { code: 1, condition: "AlreadyInitialized", description: "the escrow contract already has an admin" },
  { code: 2, condition: "NotInitialized", description: "the escrow contract has not been initialized yet" },
  { code: 3, condition: "BookingExists", description: "a booking already exists under that booking id" },
  { code: 4, condition: "BookingNotFound", description: "no booking exists under that booking id" },
  { code: 5, condition: "InvalidAmount", description: "the deposit amount must be a positive integer" },
  { code: 6, condition: "InvalidState", description: "the booking is not in a state that allows this action" },
  { code: 7, condition: "InvalidDeadline", description: "the cancellation deadline is outside the range the contract accepts" },
  { code: 8, condition: "InvalidParties", description: "the professional and the client must be different accounts" },
  { code: 9, condition: "TooEarly", description: "the free-cancellation window has not closed yet" },
  { code: 16, condition: "InvalidDisputeOpener", description: "only the booking's client or professional may open a dispute" },
  { code: 17, condition: "InvalidResolutionAmounts", description: "the resolution must distribute the full deposit with non-negative amounts" },
  { code: 18, condition: "DeadlinePassed", description: "the booking's current cancellation deadline has already passed" },
  { code: 19, condition: "RescheduleLimitReached", description: "the booking has already been rescheduled as many times as the contract allows" },
  { code: 20, condition: "DuplicateBookingId", description: "the same booking id appears more than once in one batch" },
  { code: 21, condition: "EmptyBookingList", description: "a batch call was given an empty booking list" },
  { code: 100, condition: "NoPendingAdmin", description: "there is no pending administrator proposal" },
  { code: 101, condition: "InvalidAdmin", description: "the proposed administrator is not a valid replacement" },
  { code: 102, condition: "Paused", description: "new escrow bookings are paused" },
  { code: 103, condition: "BatchTooLarge", description: "too many bookings were requested in one call" },
] as const;

export const CONTRACT_ERROR_CONDITIONS = CONTRACT_ERRORS.map((entry) => entry.condition);

export type ContractErrorCondition = (typeof CONTRACT_ERRORS)[number]["condition"];

const CONTRACT_ERROR_BY_CODE = Object.fromEntries(CONTRACT_ERRORS.map(({ code, condition }) => [code, condition])) as
  Readonly<Record<number, ContractErrorCondition>>;

/** The condition named in plain language, for the error message a caller
 * (eventually an API's `message` field) sees -- never the bare enum name
 * alone, and never the numeric code. */
const CONTRACT_ERROR_DESCRIPTIONS = Object.fromEntries(CONTRACT_ERRORS.map(({ condition, description }) => [condition, description])) as
  Readonly<Record<ContractErrorCondition, string>>;

/** A contract call the chain itself refused -- `.condition` names exactly
 * which condition in `error.rs` occurred, so a caller can branch on it
 * without parsing `.message`. */
export class ChainContractError extends Error {
  constructor(public readonly condition: ContractErrorCondition) {
    super(`Escrow contract refused the call: ${CONTRACT_ERROR_DESCRIPTIONS[condition]} (${condition}).`);
    this.name = "ChainContractError";
  }
}

/** Everything that is not a contract-level refusal: a host error this
 * catalogue does not recognize, a simulation that failed for a
 * non-contract reason, or a transaction that passed simulation and still
 * failed on submission. Still typed, still never a raw string handed
 * straight to a caller. */
export class ChainRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChainRequestError";
  }
}

const CONTRACT_ERROR_PATTERN = /Error\(Contract,\s*#(\d+)\)/;

/** Pulls a contract error's numeric code out of a Soroban host error
 * string (as returned by `simulateTransaction`'s `error` field). Pure text
 * matching -- no XDR, no network -- so it is unit-testable on its own, in
 * addition to (never instead of) the client functions that call it. */
export function parseContractErrorCode(message: string): number | undefined {
  const match = CONTRACT_ERROR_PATTERN.exec(message);
  if (!match) return undefined;
  return Number(match[1]);
}

export function contractErrorConditionForCode(code: number): ContractErrorCondition | undefined {
  return CONTRACT_ERROR_BY_CODE[code];
}

/** Translates a raw Soroban host error message into the typed error a
 * chain client function should throw: a {@link ChainContractError} naming
 * the condition when the message describes one of the contract's own
 * errors, a {@link ChainRequestError} for anything else (an unrecognized
 * code, a host trap, a network-shaped failure). */
export function translateHostErrorMessage(message: string): ChainContractError | ChainRequestError {
  const code = parseContractErrorCode(message);
  if (code === undefined) {
    return new ChainRequestError(`Escrow contract call failed: ${message}`);
  }
  const condition = contractErrorConditionForCode(code);
  if (!condition) {
    if (code >= 10 && code <= 15) {
      return new ChainRequestError("Escrow contract call failed: the Stellar Asset Contract rejected the token operation.");
    }
    return new ChainRequestError(`Escrow contract call failed with an unrecognized contract error code ${code}.`);
  }
  return new ChainContractError(condition);
}
