export function approval(cents: number, meal: boolean, self: boolean): number {
  if (self) return 9;
  if (cents > 250_000) return 3;
  if (meal ? cents >= 10_000 : cents > 50_000) return 1;
  return 0;
}
