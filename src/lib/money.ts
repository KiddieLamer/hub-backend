/**
 * Aritmetika uang skala-2 berbasis BigInt cents.
 *
 * Driver postgres.js + drizzle mengembalikan numeric(15,2) sebagai string
 * presisi penuh; konversi ke Number()/parseFloat() di tengah kalkulasi
 * membuang presisi itu. Semua jalur tulis uang lewat helper ini:
 * tidak ada float64 yang menjadi operand kalkulasi.
 */

const SCALE2_RE = /^-?\d+(\.\d{1,2})?$/

export function isScale2Money(value: string): boolean {
  return SCALE2_RE.test(value.trim())
}

/** Parse string desimal ke bilangan bulat berskala `scale` (pembulatan half-up). */
export function parseScaled(value: string, scale: number): bigint {
  const trimmed = String(value).trim()
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(trimmed)
  if (!match) throw new Error(`Invalid decimal value: ${value}`)
  const [, sign, intPart, fracPart = ''] = match
  const factor = 10n ** BigInt(scale)
  let scaled = BigInt(intPart) * factor
  if (fracPart.length <= scale) {
    scaled += BigInt(fracPart.padEnd(scale, '0') || '0')
  } else {
    const kept = BigInt(fracPart.slice(0, scale) || '0')
    const rest = fracPart.slice(scale)
    scaled += kept
    // Half-up: digit berikutnya >= 5 menaikkan magnitud (away from zero).
    if (Number(rest[0]) >= 5) scaled += 1n
  }
  return sign === '-' ? -scaled : scaled
}

/** Bagi bigint dengan pembulatan half-up (away from zero). `denominator` > 0. */
export function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n
  const abs = negative ? -numerator : numerator
  const quotient = abs / denominator
  const remainder = abs % denominator
  const rounded = remainder * 2n >= denominator ? quotient + 1n : quotient
  return negative ? -rounded : rounded
}

/** String desimal → cents (BigInt, skala-2). */
export function toCents(value: string | number): bigint {
  return parseScaled(String(value), 2)
}

/** Cents (BigInt) → string desimal skala-2, mis. -150n → "-1.50". */
export function fromCents(cents: bigint): string {
  const negative = cents < 0n
  const abs = negative ? -cents : cents
  const units = abs / 100n
  const frac = abs % 100n
  return `${negative ? '-' : ''}${units}.${String(frac).padStart(2, '0')}`
}

/** Kuantisasi string desimal ke skala-2: "33.335" → "33.34". */
export function quantizeMoney(value: string | number): string {
  return fromCents(toCents(value))
}

/**
 * Amount satu line = ROUND(quantity × unitPrice, 2), dalam cents.
 * unitPrice dikuantisasi ke cents dulu (kolom tersimpan juga skala-2),
 * quantity dibaca presisi 6 desimal.
 */
export function lineAmountCents(quantity: string | number, unitPrice: string | number): bigint {
  const qtyScaled6 = parseScaled(String(quantity), 6)
  const priceCents = toCents(unitPrice)
  return divRoundHalfUp(qtyScaled6 * priceCents, 1_000_000n)
}

/** Pajak atas subtotal (cents) dengan tarif persen string, mis. taxCents(sum, "11.00"). */
export function taxCents(subtotalCents: bigint, ratePercent: string | number): bigint {
  const rateScaled2 = parseScaled(String(ratePercent), 2)
  return divRoundHalfUp(subtotalCents * rateScaled2, 10_000n)
}

/** Tarif persen turunan (skala-2) dari nominal pajak absolut: tax/subtotal × 100. */
export function derivedRatePercent(taxCentsValue: bigint, subtotalCents: bigint): string {
  if (subtotalCents === 0n) return '0.00'
  return fromCents(divRoundHalfUp(taxCentsValue * 10_000n, subtotalCents))
}

export function sumCents(values: bigint[]): bigint {
  return values.reduce<bigint>((acc, v) => acc + v, 0n)
}
