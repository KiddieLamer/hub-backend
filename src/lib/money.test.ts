import { describe, it, expect } from 'vitest'
import { toCents, fromCents, quantizeMoney, lineAmountCents, taxCents, derivedRatePercent, sumCents, isScale2Money } from './money'

describe('money (skala-2 cents)', () => {
  it('mengkuantisasi half-up ke 2 desimal', () => {
    expect(quantizeMoney('33.335')).toBe('33.34')
    expect(quantizeMoney('33.334')).toBe('33.33')
    expect(quantizeMoney('10')).toBe('10.00')
    expect(quantizeMoney('-1.005')).toBe('-1.01')
  })

  it('line amount = ROUND(qty × unitPrice, 2) dengan harga terkuantisasi dulu', () => {
    expect(fromCents(lineAmountCents('2.5', '10.00'))).toBe('25.00')
    // unitPrice 33.335 tersimpan skala-2 sebagai 33.34 → 3 × 33.34
    expect(fromCents(lineAmountCents('3', '33.335'))).toBe('100.02')
    expect(fromCents(lineAmountCents('1', '0.10'))).toBe('0.10')
  })

  it('pajak persen dihitung atas subtotal', () => {
    expect(fromCents(taxCents(toCents('100.01'), '11.00'))).toBe('11.00')
    expect(fromCents(taxCents(toCents('99.99'), '11.00'))).toBe('11.00')
    expect(fromCents(taxCents(toCents('76.66'), '14.35'))).toBe('11.00')
  })

  it('tarif turunan dari nominal pajak absolut', () => {
    expect(derivedRatePercent(toCents('11.00'), toCents('100.00'))).toBe('11.00')
    expect(derivedRatePercent(toCents('11.00'), toCents('76.66'))).toBe('14.35')
    expect(derivedRatePercent(toCents('11.00'), 0n)).toBe('0.00')
  })

  it('penjumlahan cents eksak tanpa drift float', () => {
    expect(fromCents(sumCents([toCents('0.10'), toCents('0.20')]))).toBe('0.30')
    expect(fromCents(sumCents([toCents('110.99'), toCents('0.01')]))).toBe('111.00')
  })

  it('validasi skala-2 menolak >2 desimal', () => {
    expect(isScale2Money('150000.50')).toBe(true)
    expect(isScale2Money('150000')).toBe(true)
    expect(isScale2Money('1.005')).toBe(false)
    expect(isScale2Money('abc')).toBe(false)
  })
})
