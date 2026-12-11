import { db } from '../db'
import { notifications } from '../db/schema'

export type NewNotificationInput = {
  userId: string
  title: string
  message?: string
  type?: string
  tenantId?: string | null
  /** Modul asal (mis. 'projects') supaya lonceng/island bisa membuka window yang tepat. */
  module?: string | null
  recordId?: string | null
  actionUrl?: string | null
}

/** Simpan satu notifikasi in-app untuk seorang user. */
export async function addNotification(input: NewNotificationInput): Promise<{ id: string }> {
  const rows = await addNotifications([input])
  return rows[0]
}

/** Simpan banyak notifikasi sekaligus (mis. fan-out mention ke beberapa user). */
export async function addNotifications(inputs: NewNotificationInput[]): Promise<{ id: string }[]> {
  if (inputs.length === 0) return []
  return db
    .insert(notifications)
    .values(
      inputs.map((input) => ({
        userId: input.userId,
        title: input.title,
        message: input.message ?? null,
        type: input.type ?? 'info',
        tenantId: input.tenantId ?? null,
        module: input.module ?? null,
        recordId: input.recordId ?? null,
        actionUrl: input.actionUrl ?? null,
      })),
    )
    .returning({ id: notifications.id })
}
