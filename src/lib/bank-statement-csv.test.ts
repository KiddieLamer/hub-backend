/**
 * Unit test parser CSV statement (T-BANK-2/B5): varian umum ekspor
 * mutasi bank Indonesia (delimiter `;`, desimal koma, DD/MM/YYYY,
 * kolom debit/kredit terpisah) dan CSV polos. Sampel bersifat
 * sintetis — format file nyata pertama (B5) belum diberikan BOZ.
 */
import { describe, it, expect } from 'vitest'
import { parseStatementCsv, parseAmountCell, StatementCsvError } from './bank-statement-csv'

describe('parseStatementCsv', () => {
  it('CSV koma polos dengan tanggal YYYY-MM-DD dan nominal polos', () => {
    const csv = [
      'date,description,amount,reference',
      '2026-12-05,Transfer masuk,1000.00,REF-1',
      '2026-12-06,Biaya admin,-25.50,',
    ].join('\n')
    const lines = parseStatementCsv(csv)
    expect(lines).toEqual([
      { date: '2026-12-05', description: 'Transfer masuk', amount: '1000.00', reference: 'REF-1' },
      { date: '2026-12-06', description: 'Biaya admin', amount: '-25.50' },
    ])
  })

  it('gaya bank lokal: titik koma, DD/MM/YYYY, desimal koma, debit/kredit terpisah, BOM', () => {
    const csv = [
      'Tanggal;Keterangan;Debit;Kredit;Saldo',
      '05/12/2026;"Pembayaran, invoice X";0,00;1.500.000,00;10.000.000,00',
      '07/12/2026;Biaya admin bank;25.000,00;;9.975.000,00',
      ';Baris ringkasan tanpa tanggal;;;',
    ].join('\n')
    const lines = parseStatementCsv(`\uFEFF${csv}`)
    expect(lines).toEqual([
      { date: '2026-12-05', description: 'Pembayaran, invoice X', amount: '1500000.00' },
      { date: '2026-12-07', description: 'Biaya admin bank', amount: '-25000.00' },
    ])
  })

  it('tanggal ringkas YYYYMMDD dan pemetaan kolom kustom', () => {
    const csv = [
      'Tgl;Narasi;Mutasi;NoRef',
      '20261205;Setoran tunai;250000,00;R-9',
    ].join('\n')
    const lines = parseStatementCsv(csv, {
      mapping: { date: 'Tgl', description: 'Narasi', amount: 'Mutasi', reference: 'NoRef' },
      dateFormat: 'ymd-compact',
    })
    expect(lines[0]).toEqual({
      date: '2026-12-05', description: 'Setoran tunai', amount: '250000.00', reference: 'R-9',
    })
  })

  it('header tak dikenali dan tanggal rusak melempar error berbaris', () => {
    expect(() => parseStatementCsv('foo,bar\n1,2')).toThrow(StatementCsvError)
    const badDate = 'date,description,amount\nbukan-tanggal,X,10.00'
    try {
      parseStatementCsv(badDate)
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(StatementCsvError)
      expect((e as StatementCsvError).row).toBe(2)
    }
  })
})

describe('parseAmountCell', () => {
  it('menormalisasi format Indonesia dan polos ke skala-2', () => {
    expect(parseAmountCell('1.234.567,89')).toBe('1234567.89')
    expect(parseAmountCell('-25.000,00')).toBe('-25000.00')
    expect(parseAmountCell('1000')).toBe('1000.00')
    expect(parseAmountCell('Rp 50.000,00')).toBe('50000.00')
    expect(parseAmountCell('(1.500,00)')).toBe('-1500.00')
  })
})
