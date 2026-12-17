'use strict';

function taxableConversionBasisCents({ conversionCents, yearEndBasisCents, yearEndTotalCents }) {
  for (const [name, value] of Object.entries({
    conversionCents, yearEndBasisCents, yearEndTotalCents,
  })) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(`${name} must be a non-negative safe integer number of cents`);
    }
  }
  if (yearEndTotalCents === 0) return 0;
  return Math.floor((conversionCents * yearEndBasisCents) / yearEndTotalCents);
}

module.exports = { taxableConversionBasisCents };
