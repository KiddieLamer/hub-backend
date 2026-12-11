/**
 * Mention di chat memakai token terstruktur di dalam body:
 *   @[Nama](user:<uuid>)   → mention user (hanya peserta room)
 *   @[Ranpo AI](ai)        → minta balasan AI
 *
 * Server yang mem-parse dan mem-validasi — daftar mention TIDAK pernah
 * diambil mentah dari client. Mention ke orang di luar room diubah jadi
 * teks polos "@Nama" supaya tidak bisa dipakai memancing notifikasi ke
 * siapa pun di tenant.
 */

export const AI_MENTION = { id: 'ai', name: 'Ranpo AI' } as const

const TOKEN_RE = /@\[([^\]\n]{1,80})\]\((?:user:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|ai)\)/gi

export type MentionTarget = { name: string; userId: string | typeof AI_MENTION.id }

/** Semua mention valid secara sintaks yang ada di body. */
export function parseMentions(body: string): MentionTarget[] {
  const out: MentionTarget[] = []
  for (const m of body.matchAll(TOKEN_RE)) {
    out.push({ name: m[1]?.trim() ?? '', userId: m[2]?.toLowerCase() ?? AI_MENTION.id })
  }
  return out
}

/**
 * Buang mention yang tidak diizinkan (bukan peserta room) → teks polos "@Nama".
 * `allowedUserIds` = whitelist peserta dari server.
 */
export function sanitizeMentions(body: string, allowedUserIds: ReadonlySet<string>): string {
  return body.replace(TOKEN_RE, (whole, name: string, userId: string | undefined) => {
    if (!userId) return whole // @AI selalu boleh
    return allowedUserIds.has(userId.toLowerCase()) ? whole : `@${(name ?? '').trim()}`
  })
}

/** Target unik setelah sanitisasi: userId manusia + apakah AI diminta. */
export function mentionTargets(body: string): { userIds: string[]; mentionsAi: boolean } {
  const userIds = new Set<string>()
  let mentionsAi = false
  for (const m of parseMentions(body)) {
    if (m.userId === AI_MENTION.id) mentionsAi = true
    else userIds.add(m.userId)
  }
  return { userIds: [...userIds], mentionsAi }
}

/** Teks polos untuk snippet notifikasi / pratinjau: token jadi "@Nama". */
export function toPlainText(body: string): string {
  return body.replace(TOKEN_RE, (_w, name: string) => `@${(name ?? '').trim()}`).trim()
}

export function snippet(body: string, max = 140): string {
  const plain = toPlainText(body).replace(/\s+/g, ' ')
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain
}

/** Bentuk token mention yang benar (dipakai FE saat memilih dari autocomplete). */
export function userMentionToken(userId: string, name: string): string {
  return `@[${name.replace(/[[\]\n]/g, ' ').trim() || 'Tanpa nama'}](user:${userId})`
}

export const AI_MENTION_TOKEN = `@[${AI_MENTION.name}](${AI_MENTION.id})`

/**
 * Tautan dalam aplikasi ke sebuah room chat — dipakai di notifications.action_url
 * supaya lonceng / dynamic island bisa membuka room yang persis dimaksud
 * (bukan cuma membuka window Projects). Diparse FE di lib/chatLinks.ts.
 */
export function chatActionUrl(projectId: string, taskId?: string | null): string {
  const task = taskId ? `&taskId=${taskId}` : ''
  return `hub://chat?projectId=${projectId}${task}`
}
