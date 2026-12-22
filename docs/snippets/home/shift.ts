import { Schema } from "effect";

export const Shift = Schema.Struct({
  hours: Schema.Int,
  approved: Schema.Boolean,
});
export type Shift = typeof Shift.Type;

export const payableHours = (shift: Shift): number => shift.approved ? shift.hours : 0;
