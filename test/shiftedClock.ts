// Makes the JavaScript clock read `target` right now and keep ticking at normal speed. The test database
// (PGlite) reads this clock for now(), so rows keep their order and the tests do not depend on the day they run.
const RealDate = Date;

export function shiftClock(target: Date) {
  const offset = target.getTime() - RealDate.now();
  class ShiftedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...(args as [number]));
    }
    static override now() {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = ShiftedDate as unknown as DateConstructor;
}

export function restoreClock() {
  globalThis.Date = RealDate;
}
