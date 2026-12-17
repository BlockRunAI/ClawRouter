/**
 * Lets only the newest answer through when the same question is asked several
 * times at once. Call it before asking; the function it returns says whether
 * that answer may still be shown: false once a later question was answered.
 */
export function newestOnly(): () => () => boolean {
  let asked = 0;
  let shown = 0;
  return () => {
    const mine = ++asked;
    return () => {
      if (mine < shown) return false;
      shown = mine;
      return true;
    };
  };
}
