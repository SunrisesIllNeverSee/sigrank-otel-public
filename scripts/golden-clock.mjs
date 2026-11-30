// Test-only preload (node --import): freezes Date.now() and new Date() at GOLDEN_NOW (epoch ms) so time-dependent
// output (windows ending "now") is reproducible. Used by scripts/golden-check.mjs; never loaded by the real receiver.
const T = Number(process.env.GOLDEN_NOW);
if (Number.isFinite(T) && T > 0) {
  const R = Date;
  class FrozenDate extends R {
    constructor(...a) { if (a.length) super(...a); else super(T); }
    static now() { return T; }
  }
  globalThis.Date = FrozenDate;
}
