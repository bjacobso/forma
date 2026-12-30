import { Context, Effect, Schema } from "effect";

export const WorkerId = Schema.String.check(Schema.isPattern(new RegExp("^w-[0-9]+$", "u"))).check(Schema.isMinLength(3));
export type WorkerId = typeof WorkerId.Type;

export class PayrollUnavailable extends Schema.TaggedError<PayrollUnavailable>()("PayrollUnavailable", {
  message: Schema.String,
}) {}

export class NotCleared extends Schema.TaggedError<NotCleared>()("NotCleared", {
  reason: Schema.String,
}) {}

export class Payroll extends Context.Service<
  Payroll,
  {
    readonly enroll: (arg0: string) => Effect.Effect<void, PayrollUnavailable>;
  }
>()("Payroll") {}

export const releaseToPayroll = (
  worker: WorkerId,
  cleared: boolean,
): Effect.Effect<WorkerId, NotCleared | PayrollUnavailable, Payroll> =>
  Effect.gen(function* () {
    const payroll = yield* Payroll;
    if (cleared) {
      yield* payroll.enroll(worker);
      return worker;
    } else {
      return yield* Effect.fail(new NotCleared({ reason: "requirements outstanding" }));
    }
  });
