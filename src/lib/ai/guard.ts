/**
 * Batas keras untuk semua jalur AI — berlaku di dalam request maupun di
 * background. Angka ini mencegah run liar (loop tool, konteks raksasa).
 */
export const AI_LIMITS = {
  /** Maksimum ronde panggilan tool sebelum model wajib menjawab. */
  maxToolRounds: 6,
  /** Jumlah pesan room yang dibawa sebagai riwayat. */
  historyMessages: 25,
  /** Total karakter riwayat yang dikirim (pesan terlama dipotong duluan). */
  historyChars: 24_000,
  /** Panjang maksimum satu pesan riwayat. */
  messageChars: 2_000,
  /** Panjang maksimum hasil satu tool. */
  toolResultChars: 6_000,
  /** Batas token jawaban per panggilan. */
  maxOutputTokens: 900,
  /** Run yang macet di status running lebih lama dari ini dianggap gagal. */
  staleRunMs: 5 * 60_000,
} as const

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  // "api key: xxx", "password=xxx", "Incorrect API key provided: xxx", dsb.
  /\b(api[_\-\s]?key|access[_\-\s]?token|secret|password|sandi|token)[^:;=\n]{0,40}[:=]\s*["']?[^\s"',;.|]{6,}/gi,
]

/**
 * Tutup pola yang tampak seperti rahasia sebelum teks dikirim ke provider AI
 * atau ditulis ke log/pesan error. Best-effort, bukan pengganti izin akses.
 */
export function redactSecrets(text: string): string {
  let out = text
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[REDACTED]')
  return out
}

export function clampText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}
