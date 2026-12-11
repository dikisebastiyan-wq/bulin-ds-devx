use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite, Interval, after, everything}
use cardano/address.{Address, Script, VerificationKey, from_script, from_verification_key}
use cardano/assets.{from_lovelace, lovelace_of}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use helpers.{mock_output_reference}

// VestPay — linear vesting vault for salary / freelance streaming pay.
//
// A locker locks lovelace for a beneficiary. Nothing vests before `cliff`;
// between `start` and `end` vesting is linear; at/after `end` everything is
// vested. The beneficiary may claim repeatedly; each claim pays
// `vested(now) - claimed` and rewrites the datum with the accumulated
// `claimed`. After `recovery_time` the locker may `Cancel`: the beneficiary
// receives whatever vested but unclaimed remainder, the locker receives the
// rest, and the vault closes.
//
// Design notes (see spec/vestpay.md for the full spec):
// - Single asset (lovelace) only; datum is mutable in `claimed`.
// - `now` is the lower bound of the transaction validity range (must be
//   finite). Because the ledger guarantees the real slot >= lower bound and
//   `vested` is monotonically non-decreasing, this can never over-release.
// - Batch safety: `k` counts the tx inputs at this script address carrying a
//   datum byte-identical to the spent one. A claim requires at least `k`
//   continuation outputs (one per instance) and at least `k * paid` lovelace
//   to the beneficiary, so one output can never satisfy several inputs and
//   several instances can never be merged into fewer UTxOs.

// ------------------------------ DATUM ---------------------------------------
// ------------------------------------------------------------------------------

/// Datum of a VestPay vault. Times are POSIX milliseconds.
pub type VestPayDatum {
  beneficiary: Address,
  locker: Address,
  start: Int,
  cliff: Int,
  end: Int,
  recovery_time: Int,
  total: Int,
  claimed: Int,
}

// ----------------------------- REDEEMER -------------------------------------
// ------------------------------------------------------------------------------

pub type VestPayRedeemer {
  Claim
  Cancel
}

// ----------------------------- VALIDATOR ------------------------------------
// ------------------------------------------------------------------------------

validator vestpay {
  spend(
    datum: Option<VestPayDatum>,
    redeemer: VestPayRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    when redeemer is {
      Claim -> validate_claim(datum, own_ref, tx)
      Cancel -> validate_cancel(datum, own_ref, tx)
    }
  }

  else(_) {
    fail
  }
}

// ------------------------------ HELPERS -------------------------------------
// ------------------------------------------------------------------------------

/// Datum invariants: start < cliff <= end <= recovery_time and
/// 0 <= claimed <= total. Checked on both Claim and Cancel.
fn is_valid_datum(datum: VestPayDatum) -> Bool {
  datum.start < datum.cliff
    && datum.cliff <= datum.end
    && datum.end <= datum.recovery_time
    && 0 <= datum.claimed
    && datum.claimed <= datum.total
}

/// True iff the payment credential of `addr` is a key that signed the tx.
/// Script addresses can never satisfy this: VestPay actors must be key
/// addresses.
fn signed_by(addr: Address, tx: Transaction) -> Bool {
  when addr.payment_credential is {
    VerificationKey(vkh) -> list.has(tx.extra_signatories, vkh)
    Script(_) -> False
  }
}

/// The reference time of the transaction: the finite lower bound of its
/// validity range. None when the range is unbounded below.
fn lower_bound_now(tx: Transaction) -> Option<Int> {
  when tx.validity_range.lower_bound.bound_type is {
    Finite(now) -> Some(now)
    _ -> None
  }
}

/// Vested amount at `now`: 0 before the cliff, `total` at/after `end`,
/// linear in between (integer division; numerator and denominator are
/// positive in the middle branch, so this is a floor).
fn vested(datum: VestPayDatum, now: Int) -> Int {
  if now < datum.cliff {
    0
  } else if now >= datum.end {
    datum.total
  } else {
    datum.total * (now - datum.start) / (datum.end - datum.start)
  }
}

/// True iff the input's output carries an inline datum equal to `datum`.
fn input_has_datum(input: Input, datum: VestPayDatum) -> Bool {
  when input.output.datum is {
    InlineDatum(data) ->
      if data is VestPayDatum {
        data == datum
      } else {
        False
      }
    _ -> False
  }
}

/// True iff the output carries an inline datum equal to `datum`.
fn output_has_datum(output: Output, datum: VestPayDatum) -> Bool {
  when output.datum is {
    InlineDatum(data) ->
      if data is VestPayDatum {
        data == datum
      } else {
        False
      }
    _ -> False
  }
}

/// Total lovelace paid to `addr` across all outputs of the tx.
fn paid_to(addr: Address, tx: Transaction) -> Int {
  list.foldl(
    tx.outputs,
    0,
    fn(output, acc) {
      if output.address == addr {
        acc + lovelace_of(output.value)
      } else {
        acc
      }
    },
  )
}

/// Inputs at the script address carrying a datum byte-identical to `datum`,
/// including the spent input itself. Their count is `k`.
fn sibling_inputs(
  datum: VestPayDatum,
  script_address: Address,
  tx: Transaction,
) -> List<Input> {
  list.filter(
    tx.inputs,
    fn(input) {
      input.output.address == script_address && input_has_datum(input, datum)
    },
  )
}

// ------------------------------- CLAIM --------------------------------------
// ------------------------------------------------------------------------------

fn validate_claim(
  datum: VestPayDatum,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  expect Some(own_input) = find_input(tx.inputs, own_ref)
  let script_address = own_input.output.address
  expect Some(now) = lower_bound_now(tx)

  let paid = vested(datum, now) - datum.claimed

  let claimed_after = datum.claimed + paid
  let updated_datum = VestPayDatum { ..datum, claimed: claimed_after }

  let siblings = sibling_inputs(datum, script_address, tx)
  let k = list.length(siblings)

  // Continuation outputs carrying the updated datum at the script address.
  let continuations =
    list.filter(
      tx.outputs,
      fn(output) {
        output.address == script_address
          && output_has_datum(output, updated_datum)
      },
    )

  // Remainder that must stay locked in each continuation.
  let remainder = datum.total - claimed_after

  // A full claim needs no continuation; a partial claim needs at least one
  // continuation per spent sibling instance, each holding the full remainder.
  let continuation_ok =
    if claimed_after == datum.total {
      True
    } else {
      list.length(continuations) >= k
        && list.all(
          continuations,
          fn(output) { lovelace_of(output.value) >= remainder },
        )
    }

  is_valid_datum(datum)
    && signed_by(datum.beneficiary, tx)
    && paid > 0
    && continuation_ok
    && paid_to(datum.beneficiary, tx) >= k * paid
}

// ------------------------------- CANCEL -------------------------------------
// ------------------------------------------------------------------------------

fn validate_cancel(
  datum: VestPayDatum,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  expect Some(own_input) = find_input(tx.inputs, own_ref)
  let script_address = own_input.output.address
  expect Some(now) = lower_bound_now(tx)

  let siblings = sibling_inputs(datum, script_address, tx)
  let k = list.length(siblings)

  // Total lovelace locked across the sibling instances.
  let vault_value =
    list.foldl(
      siblings,
      0,
      fn(input, acc) { acc + lovelace_of(input.output.value) },
    )

  // At/after recovery_time the schedule is fully vested, so the beneficiary
  // is owed total - claimed per instance and the locker gets the rest.
  let due = vested(datum, now) - datum.claimed
  let locker_share = vault_value - k * due

  // No continuation of this instance may survive: the vault closes.
  let no_continuation =
    !list.any(
      tx.outputs,
      fn(output) {
        output.address == script_address && output_has_datum(output, datum)
      },
    )

  is_valid_datum(datum)
    && signed_by(datum.locker, tx)
    && now >= datum.recovery_time
    && paid_to(datum.beneficiary, tx) >= k * due
    && paid_to(datum.locker, tx) >= locker_share
    && no_continuation
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------
//
// Fixture schedule (POSIX ms): start 1000, cliff 2000, end 5000,
// recovery 8000, total 10_000_000 lovelace (10 ADA).
// vested: now 1500 -> 0; now 2000 -> 2_500_000; now 3000 -> 5_000_000;
// now 4000 -> 7_500_000; now >= 5000 -> 10_000_000.

const beneficiary_vkh: VerificationKeyHash =
  #"11111111111111111111111111111111111111111111111111111111"

const locker_vkh: VerificationKeyHash =
  #"22222222222222222222222222222222222222222222222222222222"

const other_vkh: VerificationKeyHash =
  #"33333333333333333333333333333333333333333333333333333333"

fn test_beneficiary() -> Address {
  from_verification_key(beneficiary_vkh)
}

fn test_locker() -> Address {
  from_verification_key(locker_vkh)
}

fn test_script_address() -> Address {
  from_script(#"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
}

fn test_datum(claimed: Int) -> VestPayDatum {
  VestPayDatum {
    beneficiary: test_beneficiary(),
    locker: test_locker(),
    start: 1000,
    cliff: 2000,
    end: 5000,
    recovery_time: 8000,
    total: 10_000_000,
    claimed,
  }
}

fn test_invalid_datum() -> VestPayDatum {
  // cliff (6000) after end (5000): violates start < cliff <= end.
  VestPayDatum { ..test_datum(0), cliff: 6000 }
}

fn test_unrecoverable_datum() -> VestPayDatum {
  // end (9000) after recovery_time (8000): violates end <= recovery_time.
  VestPayDatum { ..test_datum(0), end: 9000 }
}

/// A vault input holding `lovelace` at the script address with `datum`.
fn vault_input(datum: VestPayDatum, lovelace: Int, index: Int) -> Input {
  let datum_data: Data = datum
  Input {
    output_reference: mock_output_reference(index),
    output: Output {
      address: test_script_address(),
      value: from_lovelace(lovelace),
      datum: InlineDatum(datum_data),
      reference_script: None,
    },
  }
}

/// A plain payment output (no datum).
fn payment_output(addr: Address, lovelace: Int) -> Output {
  Output {
    address: addr,
    value: from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

/// A continuation output at the script address carrying `datum`.
fn continuation_output(datum: VestPayDatum, lovelace: Int) -> Output {
  let datum_data: Data = datum
  Output {
    address: test_script_address(),
    value: from_lovelace(lovelace),
    datum: InlineDatum(datum_data),
    reference_script: None,
  }
}

fn test_tx(
  inputs: List<Input>,
  outputs: List<Output>,
  signers: List<VerificationKeyHash>,
  range: Interval,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    extra_signatories: signers,
    validity_range: range,
  }
}

/// Mid-period claim: now 3000, claimed 0 -> vested 5M, paid 5M,
/// continuation holds the remaining 5M with claimed' = 5M.
fn mid_claim_tx() -> Transaction {
  let datum = test_datum(0)
  let updated = VestPayDatum { ..datum, claimed: 5_000_000 }
  test_tx(
    [vault_input(datum, 10_000_000, 0)],
    [
      continuation_output(updated, 5_000_000),
      payment_output(test_beneficiary(), 5_000_000),
    ],
    [beneficiary_vkh],
    after(3000),
  )
}

test success_claim_mid_period() {
  vestpay.spend(
    Some(test_datum(0)),
    Claim,
    mock_output_reference(0),
    mid_claim_tx(),
  )
}

test fail_claim_before_cliff() fail {
  // now 1500 < cliff 2000 -> vested 0, paid 0.
  let datum = test_datum(0)
  let tx =
    test_tx(
      [vault_input(datum, 10_000_000, 0)],
      [payment_output(test_beneficiary(), 0)],
      [beneficiary_vkh],
      after(1500),
    )
  vestpay.spend(Some(datum), Claim, mock_output_reference(0), tx)
}

test success_claim_at_cliff() {
  // now 2000 == cliff -> vested 2.5M, paid 2.5M.
  let datum = test_datum(0)
  let updated = VestPayDatum { ..datum, claimed: 2_500_000 }
  let tx =
    test_tx(
      [vault_input(datum, 10_000_000, 0)],
      [
        continuation_output(updated, 7_500_000),
        payment_output(test_beneficiary(), 2_500_000),
      ],
      [beneficiary_vkh],
      after(2000),
    )
  vestpay.spend(Some(datum), Claim, mock_output_reference(0), tx)
}

test success_claim_after_end_full() {
  // now 6000 >= end -> vested 10M, paid 10M, no continuation needed.
  let datum = test_datum(0)
  let tx =
    test_tx(
      [vault_input(datum, 10_000_000, 0)],
      [payment_output(test_beneficiary(), 10_000_000)],
      [beneficiary_vkh],
      after(6000),
    )
  vestpay.spend(Some(datum), Claim, mock_output_reference(0), tx)
}

test success_double_claim_accounting() {
  // Second claim: claimed 5M, now 4000 -> vested 7.5M, paid 2.5M,
  // claimed' accumulates to 7.5M, continuation holds 2.5M.
  let datum = test_datum(5_000_000)
  let updated = VestPayDatum { ..datum, claimed: 7_500_000 }
  let tx =
    test_tx(
      [vault_input(datum, 5_000_000, 0)],
      [
        continuation_output(updated, 2_500_000),
        payment_output(test_beneficiary(), 2_500_000),
      ],
      [beneficiary_vkh],
      after(4000),
    )
  vestpay.spend(Some(datum), Claim, mock_output_reference(0), tx)
}

test success_claim_batch_two_instances() {
  // Two identical-datum vaults claimed in one tx: k = 2 needs two
  // continuations and 2 * paid to the beneficiary.
  let datum = test_datum(0)
  let updated = VestPayDatum { ..datum, claimed: 5_000_000 }
  let tx =
    test_tx(
      [vault_input(datum, 10_000_000, 0), vault_input(datum, 10_000_000, 1)],
      [
        continuation_output(updated, 5_000_000),
        continuation_output(updated, 5_000_000),
        payment_output(test_beneficiary(), 10_000_000),
      ],
      [beneficiary_vkh],
      after(3000),
    )
  vestpay.spend(Some(datum), Claim, mock_output_reference(0), tx)
}

test fail_claim_wrong_signer() fail {
  // Signed by the locker instead of the beneficiary.
  let tx =
    Transaction {
      ..mid_claim_tx(),
      extra_signatories: [locker_vkh],
    }
  vestpay.spend(Some(test_datum(0)), Claim, mock_output_reference(0), tx)
}

test fail_claim_short_continuation() fail {
  // Continuation holds 1 lovelace less than the required remainder.
  let datum = test_datum(0)
  let updated = VestPayDatum { ..datum, claimed: 5_000_000 }
  let tx =
    test_tx(
      [vault_input(datum, 10_000_000, 0)],
      [
        continuation_output(updated, 4_999_999),
        payment_output(test_beneficiary(), 5_000_000),
      ],
      [beneficiary_vkh],
      after(3000),
    )
  vestpay.spend(Some(datum), Claim, mock_output_reference(0), tx)
}

test fail_claim_wrong_continuation_datum() fail {
  // Continuation tries to reset claimed to 0 instead of 5M.
  let datum = test_datum(0)
  let tx =
    test_tx(
      [vault_input(datum, 10_000_000, 0)],
      [
        continuation_output(datum, 5_000_000),
        payment_output(test_beneficiary(), 5_000_000),
      ],
      [beneficiary_vkh],
      after(3000),
    )
  vestpay.spend(Some(datum), Claim, mock_output_reference(0), tx)
}

test fail_claim_beneficiary_underpaid() fail {
  // Beneficiary receives 1 lovelace less than the vested amount.
  let datum = test_datum(0)
  let updated = VestPayDatum { ..datum, claimed: 5_000_000 }
  let tx =
    test_tx(
      [vault_input(datum, 10_000_000, 0)],
      [
        continuation_output(updated, 5_000_000),
        payment_output(test_beneficiary(), 4_999_999),
      ],
      [beneficiary_vkh],
      after(3000),
    )
  vestpay.spend(Some(datum), Claim, mock_output_reference(0), tx)
}

test fail_claim_invalid_datum() fail {
  // Datum violates cliff <= end.
  let datum = test_invalid_datum()
  let tx =
    test_tx(
      [vault_input(datum, 10_000_000, 0)],
      [payment_output(test_beneficiary(), 5_000_000)],
      [beneficiary_vkh],
      after(3000),
    )
  vestpay.spend(Some(datum), Claim, mock_output_reference(0), tx)
}

test fail_claim_unbounded_time() fail {
  // Validity range with no finite lower bound: no trustworthy `now`.
  let tx =
    Transaction {
      ..mid_claim_tx(),
      validity_range: everything,
    }
  vestpay.spend(Some(test_datum(0)), Claim, mock_output_reference(0), tx)
}

test fail_claim_double_satisfaction() fail {
  // Two identical-datum vaults spent but only one continuation: the single
  // continuation must not satisfy both instances (k = 2).
  let datum = test_datum(0)
  let updated = VestPayDatum { ..datum, claimed: 5_000_000 }
  let tx =
    test_tx(
      [vault_input(datum, 10_000_000, 0), vault_input(datum, 10_000_000, 1)],
      [
        continuation_output(updated, 5_000_000),
        payment_output(test_beneficiary(), 5_000_000),
      ],
      [beneficiary_vkh],
      after(3000),
    )
  vestpay.spend(Some(datum), Claim, mock_output_reference(0), tx)
}

/// Cancel after recovery: claimed 5M, vault holds 7M (5M remainder + 2M
/// buffer), now 9000 -> due 5M to beneficiary, 2M to locker.
fn cancel_tx() -> Transaction {
  let datum = test_datum(5_000_000)
  test_tx(
    [vault_input(datum, 7_000_000, 0)],
    [
      payment_output(test_beneficiary(), 5_000_000),
      payment_output(test_locker(), 2_000_000),
    ],
    [locker_vkh],
    after(9000),
  )
}

test success_cancel_after_recovery() {
  vestpay.spend(
    Some(test_datum(5_000_000)),
    Cancel,
    mock_output_reference(0),
    cancel_tx(),
  )
}

test success_cancel_fully_claimed() {
  // claimed == total -> due 0, the whole vault (buffer) goes to the locker.
  let datum = test_datum(10_000_000)
  let tx =
    test_tx(
      [vault_input(datum, 2_000_000, 0)],
      [payment_output(test_locker(), 2_000_000)],
      [locker_vkh],
      after(9000),
    )
  vestpay.spend(Some(datum), Cancel, mock_output_reference(0), tx)
}

test fail_cancel_before_recovery() fail {
  // now 7000 < recovery_time 8000.
  let tx = Transaction { ..cancel_tx(), validity_range: after(7000) }
  vestpay.spend(Some(test_datum(5_000_000)), Cancel, mock_output_reference(0), tx)
}

test fail_cancel_wrong_signer() fail {
  // Signed by the beneficiary instead of the locker.
  let tx = Transaction { ..cancel_tx(), extra_signatories: [beneficiary_vkh] }
  vestpay.spend(Some(test_datum(5_000_000)), Cancel, mock_output_reference(0), tx)
}

test fail_cancel_with_continuation() fail {
  // Cancel must close the vault: a continuation carrying the same datum
  // is not allowed.
  let datum = test_datum(5_000_000)
  let tx =
    test_tx(
      [vault_input(datum, 7_000_000, 0)],
      [
        payment_output(test_beneficiary(), 5_000_000),
        payment_output(test_locker(), 2_000_000),
        continuation_output(datum, 5_000_000),
      ],
      [locker_vkh],
      after(9000),
    )
  vestpay.spend(Some(datum), Cancel, mock_output_reference(0), tx)
}

test fail_cancel_invalid_datum() fail {
  // Datum violates end <= recovery_time.
  let datum = test_unrecoverable_datum()
  let tx =
    test_tx(
      [vault_input(datum, 10_000_000, 0)],
      [
        payment_output(test_beneficiary(), 10_000_000),
        payment_output(test_locker(), 0),
      ],
      [locker_vkh],
      after(9500),
    )
  vestpay.spend(Some(datum), Cancel, mock_output_reference(0), tx)
}

test fail_claim_from_unrelated_signer() fail {
  // Signed by a third party who is neither beneficiary nor locker.
  let tx = Transaction { ..mid_claim_tx(), extra_signatories: [other_vkh] }
  vestpay.spend(Some(test_datum(0)), Claim, mock_output_reference(0), tx)
}
