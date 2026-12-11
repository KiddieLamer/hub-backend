import { Hono } from 'hono'
import { z } from 'zod'
import { and, asc, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm'
import { db } from '../../db'
import { aiRuns, chatMessages, chatReads, taskAssignees, tasks, users } from '../../db/schema'
import { authMiddleware, type AuthUser, type Variables as AuthVariables } from '../../middleware/auth'
import { hasModulePermission, requireModuleAccessExcept } from '../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../middleware/tenant'
import { validate, getValidated } from '../../middleware/validate'
import { recordAudit } from '../../lib/audit'
import {
  RoomAccessError, resolveRoom, listParticipants, roomLabel, type Participant,
} from '../../lib/chat-access'
import { AI_MENTION, chatActionUrl, mentionTargets, sanitizeMentions, snippet } from '../../lib/mentions'
import { addNotifications } from '../../lib/notifications'
import { AI_LIMITS } from '../../lib/ai/guard'
import { launchAiReply, releaseAiUser, reserveAiUser } from '../../lib/ai/run'

type Variables = AuthVariables & TenantVariables

const chat = new Hono<{ Variables: Variables }>()
chat.use('*', authMiddleware)
chat.use('*', tenantMiddleware)
// GET butuh projects:read, mutasi butuh projects:write (aturan modul yang sama
// dengan kanban) — lalu ditambah cek peserta room di setiap handler.
// Pengecualian: PATCH /read hanya menandai "sudah dibaca sampai mana" milik
// user sendiri, jadi member read-only tetap boleh (dicek projects:read di handler).
chat.use('*', requireModuleAccessExcept('projects:read', 'projects:write', [{ suffix: '/read', method: 'PATCH' }]))

const uuidSchema = z.string().uuid()

const sendSchema = z.object({
  projectId: uuidSchema,
  // null / tidak dikirim = room project.
  taskId: uuidSchema.nullable().optional(),
  body: z.string().trim().min(1).max(4000),
  replyToId: uuidSchema.optional(),
})

const readSchema = z.object({
  projectId: uuidSchema,
  // null / tidak dikirim = room project.
  taskId: uuidSchema.nullable().optional(),
})

const messagesQuerySchema = z.object({
  projectId: uuidSchema,
  taskId: uuidSchema.optional(),
  // Kursor polling = `seq` pesan terakhir yang sudah dimuat.
  after: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

type Room = NonNullable<Awaited<ReturnType<typeof resolveRoom>>>

/** `count(*)::int` sebagai angka (bukan string) dari postgres. */
const sqlCount = () => sql<number>`count(*)::int`

/** Pesan dari orang lain ATAU dari AI (author AI = NULL, jadi `<>` saja tidak cukup). */
const fromOthers = (userId: string) =>
  sql`(${chatMessages.authorId} is null or ${chatMessages.authorId} <> ${userId})`

const roomWhere = (room: Pick<Room, 'projectId' | 'taskId'>) =>
  room.taskId
    ? and(eq(chatMessages.projectId, room.projectId), eq(chatMessages.taskId, room.taskId))
    : and(eq(chatMessages.projectId, room.projectId), isNull(chatMessages.taskId))

async function upsertRead(userId: string, projectId: string, taskId: string | null, at = new Date()) {
  const where = and(
    eq(chatReads.userId, userId),
    eq(chatReads.projectId, projectId),
    taskId ? eq(chatReads.taskId, taskId) : isNull(chatReads.taskId),
  )
  const existing = await db.select({ id: chatReads.id }).from(chatReads).where(where).limit(1)
  if (existing[0]) {
    await db.update(chatReads).set({ lastReadAt: at }).where(eq(chatReads.id, existing[0].id))
  } else {
    await db.insert(chatReads).values({ userId, projectId, taskId })
  }
  return at
}

type AuthorRow = { id: string; fullName: string | null; avatarUrl: string | null }

// GET /api/chat/messages?projectId=&taskId=&after=<seq terakhir>&limit=
// Muat riwayat (N pesan terakhir) atau polling (pesan setelah kursor `after`).
chat.get('/messages', validate(messagesQuerySchema, 'query'), async (c) => {
  const user = c.get('user')
  const q = getValidated<typeof messagesQuerySchema>(c, 'query')!

  let room: Room
  try {
    room = await resolveRoom(c.get('tenant'), user, { projectId: q.projectId, taskId: q.taskId })
  } catch (err) {
    if (err instanceof RoomAccessError) return c.json({ error: err.message }, err.status)
    throw err
  }
  if (!room.canRead) {
    return c.json({ error: 'Anda bukan peserta room chat ini' }, 403)
  }

  const base = roomWhere(room)
  const limit = q.limit ?? 50
  // seq monotonic + filter room → pesan baru tidak pernah terlewat atau terkirim dua kali.
  const rows = q.after
    ? await db.select().from(chatMessages).where(and(base, gt(chatMessages.seq, q.after))).orderBy(asc(chatMessages.seq)).limit(limit)
    : (await db.select().from(chatMessages).where(base).orderBy(desc(chatMessages.seq)).limit(limit)).reverse()

  const authorIds = [...new Set(rows.map((r) => r.authorId).filter((id): id is string => Boolean(id)))]
  const authors: AuthorRow[] = authorIds.length
    ? await db.select({ id: users.id, fullName: users.fullName, avatarUrl: users.avatarUrl }).from(users).where(inArray(users.id, authorIds))
    : []
  const authorOf = new Map(authors.map((a) => [a.id, a]))

  const readRow = await db.select({ lastReadAt: chatReads.lastReadAt }).from(chatReads).where(and(
    eq(chatReads.userId, user.id), eq(chatReads.projectId, room.projectId),
    room.taskId ? eq(chatReads.taskId, room.taskId) : isNull(chatReads.taskId),
  )).limit(1)
  const lastReadAt = readRow[0]?.lastReadAt ?? null

  const [{ unread }] = await db.select({ unread: sqlCount() }).from(chatMessages).where(and(
    base,
    isNull(chatMessages.deletedAt),
    fromOthers(user.id),
    ...(lastReadAt ? [gt(chatMessages.createdAt, lastReadAt)] : []),
  ))

  // "AI sedang mengetik": ada run berjalan yang dipicu dari room ini.
  let aiPending = false
  const running = await db.select({ triggerMessageId: aiRuns.triggerMessageId }).from(aiRuns)
    .where(and(eq(aiRuns.tenantId, room.tenantId), eq(aiRuns.status, 'running')))
  if (running.length > 0) {
    const triggerIds = running.map((r) => r.triggerMessageId).filter((id): id is string => Boolean(id))
    if (triggerIds.length > 0) {
      const triggers = await db.select({ id: chatMessages.id }).from(chatMessages).where(and(inArray(chatMessages.id, triggerIds), base))
      aiPending = triggers.length > 0
    }
  }

  const participants: Participant[] = await listParticipants(room)

  return c.json({
    room: {
      projectId: room.projectId,
      projectName: room.projectName,
      taskId: room.taskId,
      taskTitle: room.taskTitle,
      isAdmin: room.isAdmin,
    },
    participants,
    lastReadAt,
    unread,
    aiPending,
    messages: rows.map((m) => ({
      id: m.id,
      seq: m.seq,
      projectId: m.projectId,
      taskId: m.taskId ?? null,
      authorId: m.authorId,
      authorType: m.authorType,
      author: m.authorId ? authorOf.get(m.authorId) ?? null : null,
      body: m.deletedAt ? null : m.body,
      mentions: (m.mentions ?? []) as string[],
      replyToId: m.replyToId ?? null,
      createdAt: m.createdAt,
      deleted: Boolean(m.deletedAt),
    })),
  })
})

// GET /api/chat/unread?projectId= — jumlah belum dibaca per room yang boleh
// dilihat user (untuk badge di kanban / daftar task).
chat.get('/unread', validate(readSchema, 'query'), async (c) => {
  const user = c.get('user')
  const q = getValidated<typeof readSchema>(c, 'query')!

  let room: Room
  try {
    room = await resolveRoom(c.get('tenant'), user, { projectId: q.projectId })
  } catch (err) {
    if (err instanceof RoomAccessError) return c.json({ error: err.message }, err.status)
    throw err
  }
  // Member project / admin melihat semua room (termasuk room project); selain
  // itu hanya room task tempat dia assignee. Bukan keduanya → bukan peserta.
  const seesAll = room.isMember || room.isAdmin
  let visibleTasks: Set<string> | null = null
  if (!seesAll) {
    const assigned = await db.select({ taskId: taskAssignees.taskId }).from(taskAssignees)
      .where(and(
        eq(taskAssignees.userId, user.id),
        inArray(
          taskAssignees.taskId,
          db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.projectId, q.projectId), isNull(tasks.deletedAt))),
        ),
      ))
    visibleTasks = new Set(assigned.map((a) => a.taskId))
    if (visibleTasks.size === 0) {
      return c.json({ error: 'Anda bukan peserta project ini' }, 403)
    }
  }

  const readRows = await db.select({ taskId: chatReads.taskId, lastReadAt: chatReads.lastReadAt }).from(chatReads)
    .where(and(eq(chatReads.userId, user.id), eq(chatReads.projectId, q.projectId)))
  const lastRead = new Map<string, Date>(readRows.map((r) => [r.taskId ?? 'project', r.lastReadAt]))

  const earliest = lastRead.size > 0 ? new Date(Math.min(...[...lastRead.values()].map((d) => d.getTime()))) : null
  const since = new Date(Date.now() - 30 * 86400_000)
  const from = earliest && earliest > since ? earliest : since
  const rows = await db.select({ taskId: chatMessages.taskId, authorId: chatMessages.authorId, createdAt: chatMessages.createdAt })
    .from(chatMessages)
    .where(and(
      eq(chatMessages.projectId, q.projectId),
    isNull(chatMessages.deletedAt),
    fromOthers(user.id),
    gt(chatMessages.createdAt, from),
    ))

  const rooms = new Map<string, { taskId: string | null; unread: number; lastMessageAt: string }>()
  for (const r of rows) {
    const key = r.taskId ?? 'project'
    if (!r.taskId && !seesAll) continue
    if (r.taskId && visibleTasks && !visibleTasks.has(r.taskId)) continue
    const lr = lastRead.get(key)
    if (lr && r.createdAt <= lr) continue
    const cur = rooms.get(key) ?? { taskId: r.taskId, unread: 0, lastMessageAt: r.createdAt.toISOString() }
    cur.unread += 1
    if (r.createdAt.toISOString() > cur.lastMessageAt) cur.lastMessageAt = r.createdAt.toISOString()
    rooms.set(key, cur)
  }
  const list = [...rooms.values()]
  return c.json({ rooms: list, totalUnread: list.reduce((s, r) => s + r.unread, 0) })
})

// POST /api/chat/messages — kirim pesan; mention divalidasi server, @Ranpo AI
// memicu balasan AI di background.
chat.post('/messages', validate(sendSchema, 'json'), async (c) => {
  const user: AuthUser = c.get('user')
  const tenant = c.get('tenant')
  const body = getValidated<typeof sendSchema>(c, 'json')!

  let room: Room
  try {
    room = await resolveRoom(tenant, user, { projectId: body.projectId, taskId: body.taskId })
  } catch (err) {
    if (err instanceof RoomAccessError) return c.json({ error: err.message }, err.status)
    throw err
  }
  if (!room.canRead) {
    return c.json({ error: 'Anda bukan peserta room chat ini' }, 403)
  }
  if (body.replyToId) {
    const parent = await db.select({ id: chatMessages.id }).from(chatMessages)
      .where(and(eq(chatMessages.id, body.replyToId), roomWhere(room))).limit(1)
    if (!parent[0]) return c.json({ error: 'Pesan yang dibalas tidak ada di room ini' }, 404)
  }

  // Satu permintaan AI aktif per user — cegah spam @AI beruntun. Cek DB
  // menangkap run dari instance lain; klaim in-process menahan dua request
  // yang tiba bersamaan.
  let aiSlot: symbol | null = null
  if (mentionTargets(body.body).mentionsAi) {
    const [{ value: active }] = await db.select({ value: sqlCount() }).from(aiRuns).where(and(
      eq(aiRuns.userId, user.id), eq(aiRuns.status, 'running'),
      gt(aiRuns.createdAt, new Date(Date.now() - AI_LIMITS.staleRunMs)),
    ))
    aiSlot = active > 0 ? null : reserveAiUser(user.id)
    if (!aiSlot) {
      return c.json({ error: 'Tunggu balasan Ranpo AI yang sebelumnya selesai dulu' }, 429)
    }
  }

  const participants = await listParticipants(room)
  const allowed = new Set(participants.map((p) => p.userId))
  const clean = sanitizeMentions(body.body, allowed)
  const targets = mentionTargets(clean)

  let message: typeof chatMessages.$inferSelect
  try {
    ;[message] = await db.insert(chatMessages).values({
      tenantId: room.tenantId,
      projectId: room.projectId,
      taskId: room.taskId,
      authorId: user.id,
      authorType: 'user',
      body: clean,
      mentions: [...targets.userIds, ...(targets.mentionsAi ? [AI_MENTION.id] : [])],
      replyToId: body.replyToId ?? null,
    }).returning()
  } catch (err) {
    if (aiSlot) releaseAiUser(user.id, aiSlot)
    throw err
  }

  try {
    await upsertRead(user.id, room.projectId, room.taskId, message.createdAt)

    const notified = targets.userIds.filter((id) => id !== user.id)
    if (notified.length > 0) {
      const author = user.fullName?.trim() || user.email
      await addNotifications(
        notified.map((userId) => ({
          userId,
          title: `${author} men@ Anda di ${roomLabel(room)}`,
          message: snippet(clean),
          type: 'mention',
          tenantId: room.tenantId,
          module: 'projects',
          recordId: room.taskId ?? room.projectId,
          actionUrl: chatActionUrl(room.projectId, room.taskId),
        })),
      )
    }
  } catch (err) {
    // Slot harus dilepas di semua jalur gagal, kalau tidak user terkunci 429 selamanya.
    if (aiSlot) releaseAiUser(user.id, aiSlot)
    throw err
  }

  if (aiSlot) {
    // Background: pengirim tidak menunggu LLM; jawaban muncul lewat polling.
    launchAiReply({
      tenantRole: tenant.tenantRole,
      user,
      triggerMessageId: message.id,
      requestMeta: {
        ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null,
        userAgent: c.req.header('user-agent') || null,
      },
    }, aiSlot)
  }

  const [self] = await db.select({ avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, user.id)).limit(1)
  return c.json({
    message: {
      id: message.id,
      seq: message.seq,
      projectId: message.projectId,
      taskId: message.taskId ?? null,
      authorId: message.authorId,
      authorType: message.authorType,
      author: { id: user.id, fullName: user.fullName, avatarUrl: self?.avatarUrl ?? null },
      body: message.body,
      mentions: message.mentions as string[],
      replyToId: message.replyToId ?? null,
      createdAt: message.createdAt,
      deleted: false,
    },
  }, 201)
})

// PATCH /api/chat/read — tandai room dibaca sampai sekarang.
chat.patch('/read', validate(readSchema, 'json'), async (c) => {
  const user = c.get('user')
  const body = getValidated<typeof readSchema>(c, 'json')!
  if (!hasModulePermission(c, 'projects:read')) {
    return c.json({ error: 'Forbidden' }, 403)
  }

  let room: Room
  try {
    room = await resolveRoom(c.get('tenant'), user, { projectId: body.projectId, taskId: body.taskId })
  } catch (err) {
    if (err instanceof RoomAccessError) return c.json({ error: err.message }, err.status)
    throw err
  }
  if (!room.canRead) {
    return c.json({ error: 'Anda bukan peserta room chat ini' }, 403)
  }

  const lastReadAt = await upsertRead(user.id, room.projectId, room.taskId)
  return c.json({ lastReadAt })
})

// DELETE /api/chat/messages/:id — hapus lembut; penulis sendiri atau admin room.
chat.delete('/messages/:id', async (c) => {
  const user = c.get('user')
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const message = await db.select().from(chatMessages).where(eq(chatMessages.id, id)).limit(1)
  const target = message[0]
  if (!target) return c.json({ error: 'Pesan tidak ditemukan' }, 404)

  let room: Room
  try {
    room = await resolveRoom(tenant, user, { projectId: target.projectId, taskId: target.taskId })
  } catch (err) {
    if (err instanceof RoomAccessError) return c.json({ error: err.message }, err.status)
    throw err
  }
  const isAuthor = target.authorType === 'user' && target.authorId === user.id
  if (!room.canRead || (!isAuthor && !room.isAdmin)) {
    return c.json({ error: 'Tidak boleh menghapus pesan ini' }, 403)
  }
  if (target.deletedAt) return c.json({ message: 'Pesan sudah terhapus' })

  await db.update(chatMessages).set({ deletedAt: new Date() }).where(eq(chatMessages.id, id))
  await recordAudit(c, room.tenantId, {
    action: 'chat.delete',
    module: 'chat',
    recordId: id,
    oldValues: { authorId: target.authorId, authorType: target.authorType },
  })
  return c.json({ message: 'Pesan dihapus' })
})

export default chat
