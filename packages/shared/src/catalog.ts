// The event catalogue: every event type and version on the bus is defined
// here, so producers and consumers share one schema. docs/events.md mirrors
// this file.
import { z } from 'zod';
import { defineEvent } from './events.ts';

/** Scaffold-only: proves the outbox -> stream -> consumer round trip. */
export const HelloPinged = defineEvent(
  'hello.pinged',
  1,
  z.object({ pingId: z.uuid(), message: z.string() }),
);

// ---------- applications ----------

/** A new application exists. Payments opens a fee charge from it. */
export const ApplicationSubmitted = defineEvent(
  'applications.submitted',
  1,
  z.object({
    applicationId: z.uuid(),
    applicationNo: z.number().int(),
    feeAmountPaise: z.number().int().nonnegative(), // 0 = waived
    appliedAt: z.iso.datetime(),
  }),
);

/** Fee paid or waived: the applicant is ready for seat allocation. */
export const ApplicationConfirmed = defineEvent(
  'applications.confirmed',
  1,
  z.object({
    applicationId: z.uuid(),
    applicationNo: z.number().int(),
    appliedAt: z.iso.datetime(),
    dob: z.iso.date(),
    districtPrefs: z.array(z.number().int()).length(3),
    needsGroundFloor: z.boolean(),
    needsScribe: z.boolean(),
    feeStatus: z.enum(['paid', 'waived']),
  }),
);

// ---------- payments ----------

const Purpose = z.enum(['exam_fee', 'objection']);

/** A charge became paid. Emitted exactly once per charge. */
export const PaymentSucceeded = defineEvent(
  'payments.succeeded',
  1,
  z.object({
    chargeId: z.uuid(),
    applicationId: z.uuid(),
    purpose: Purpose,
    reference: z.string(), // '' for exam fee; objection id for objections
    amountPaise: z.number().int().positive(),
    attemptId: z.uuid(),
    gatewayTxnId: z.string(),
  }),
);

/** Money must go back (duplicate capture, or upheld objection). Consumed by payments itself. */
export const RefundRequested = defineEvent(
  'payments.refund_requested',
  1,
  z.object({
    refundId: z.uuid(),
    chargeId: z.uuid(),
    attemptId: z.uuid(),
    gatewayTxnId: z.string(),
    amountPaise: z.number().int().positive(),
    reason: z.enum(['duplicate_capture', 'objection_upheld']),
  }),
);

/** The gateway confirmed the refund. Emitted exactly once per refund. */
export const PaymentRefunded = defineEvent(
  'payments.refunded',
  1,
  z.object({
    refundId: z.uuid(),
    chargeId: z.uuid(),
    applicationId: z.uuid(),
    purpose: Purpose,
    reference: z.string(),
    amountPaise: z.number().int().positive(),
    reason: z.enum(['duplicate_capture', 'objection_upheld']),
  }),
);

// ---------- allocation ----------

/** A run finished. Consumers page through the assignments by reference. */
export const AllocationPublished = defineEvent(
  'allocation.published',
  1,
  z.object({
    runId: z.uuid(),
    resultHash: z.string(),
    allocated: z.number().int(),
    unallocated: z.number().int(),
  }),
);

/** One candidate's seat changed after publication (e.g. a centre cancelled). */
export const SeatChanged = defineEvent(
  'allocation.seat_changed',
  1,
  z.object({
    runId: z.uuid(), // the amendment run that is now current
    amendsRunId: z.uuid(),
    applicationId: z.uuid(),
    applicationNo: z.number().int(),
    centreId: z.number().int(),
    centreName: z.string(),
    district: z.number().int(),
    shift: z.number().int(),
    seatNo: z.number().int(),
    fromCentreId: z.number().int(),
    reason: z.string(),
  }),
);

// ---------- admit cards ----------

/** Every card of a release run is generated and stored (no gaps). */
export const AdmitCardRunCompleted = defineEvent(
  'admitcards.run_completed',
  1,
  z.object({ cardRunId: z.uuid(), allocationRunId: z.uuid(), total: z.number().int(), durationMs: z.number().int() }),
);

/** A card was replaced or withdrawn; it must show as invalid everywhere (invariant 8). */
export const AdmitCardInvalidated = defineEvent(
  'admitcards.invalidated',
  1,
  z.object({ cardId: z.uuid(), applicationId: z.uuid(), version: z.number().int(), reason: z.string() }),
);

// ---------- scanning ----------

/**
 * A sheet was received for the FIRST time (re-uploads never emit this again).
 * status: read (marks available) | needs_review (some marks unreadable) |
 *         corrupt (file unusable).
 */
const SheetReceivedV1Schema = z.object({
    sheetId: z.string(),
    applicationNo: z.number().int().nullable(),
    shift: z.number().int().nullable(),
    status: z.enum(['read', 'needs_review', 'corrupt']),
    marks: z.string().nullable(),
    unreadable: z.array(z.number().int()),
    imageKey: z.string(),
    sha256: z.string(),
    uploadId: z.uuid(),
  });
export const SheetReceivedV1 = defineEvent('scanning.sheet_received', 1, SheetReceivedV1Schema);

/**
 * v2 (scenario 17) adds the hub that uploaded the sheet. Additive, so v1-only
 * consumers keep working; v1 messages are upcast with hubId 'unknown'.
 * Rollout rule: consumers learn a version before any producer emits it.
 */
export const SheetReceived = defineEvent(
  'scanning.sheet_received',
  2,
  SheetReceivedV1Schema.extend({ hubId: z.string() }),
  (prev: z.infer<typeof SheetReceivedV1Schema>) => ({ ...prev, hubId: 'unknown' }),
);

// ---------- scoring ----------

/** A new answer-key version for a shift (provisional or final). */
export const KeyPublished = defineEvent(
  'scoring.key_published',
  1,
  z.object({ shift: z.number().int(), version: z.number().int(), status: z.enum(['provisional', 'final']), reason: z.string() }),
);

/**
 * A new normalisation version exists: marks for every scored sheet, traceable
 * to (sheet, key version, normalisation version). Consumers read the marks by
 * reference from the scoring API.
 */
export const MarksRevised = defineEvent(
  'scoring.marks_revised',
  1,
  z.object({
    normVersion: z.number().int(),
    keyVersions: z.record(z.string(), z.number().int()),
    allKeysFinal: z.boolean(),
    sheets: z.number().int(),
    reason: z.string(),
  }),
);

// ---------- results ----------

/**
 * A numbered result revision is built and scheduled. It becomes visible to
 * lookups only at publishAt (platform clock). Every correction is a new
 * revision with a reason (invariant 7).
 */
export const ResultRevisionReady = defineEvent(
  'results.revision_ready',
  1,
  z.object({
    revision: z.number().int(),
    normVersion: z.number().int(),
    publishAt: z.iso.datetime(),
    reason: z.string(),
    entries: z.number().int(),
    changedFromPrevious: z.number().int(),
  }),
);

// ---------- objections (owned by scoring) ----------

/** A candidate objected to a question; payments opens a Rs 100 charge for it. */
export const ObjectionRaised = defineEvent(
  'scoring.objection_raised',
  1,
  z.object({ objectionId: z.uuid(), applicationId: z.uuid(), applicationNo: z.number().int(), shift: z.number().int(), question: z.number().int(), amountPaise: z.number().int().positive() }),
);

/** Experts upheld the objection: its fee must be refunded, exactly once. */
export const ObjectionUpheld = defineEvent(
  'scoring.objection_upheld',
  1,
  z.object({ objectionId: z.uuid(), applicationId: z.uuid(), shift: z.number().int(), question: z.number().int() }),
);

/** A candidate changed their photo: a generated admit card must be reissued. */
export const PhotoUpdated = defineEvent(
  'applications.photo_updated',
  1,
  z.object({ applicationId: z.uuid(), photoKey: z.string() }),
);
