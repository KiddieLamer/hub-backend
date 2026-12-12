import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db'
import {
  projects,
  tasks,
  kanbanColumns,
  taskAssignees,
  taskComments,
  users,
} from '../../db/schema'
import type { AuthUser } from '../../middleware/auth'
import type { TenantContext } from '../../middleware/tenant'
import { listParticipants, roomLabel, type RoomAccess } from '../chat-access'
import { addNotifications } from '../notifications'
import { chatActionUrl, userMentionToken } from '../mentions'
import { clampText } from './guard'

/**
 * Daftar tertutup (allowlist) hal yang boleh dilakukan AI.
 *
 * Inilah guardrail intinya: AI tidak punya akses DB bebas dan tidak bisa
 * memilih sendiri query. Setiap tool di bawah:
 *  - membatasi query ke tenant pemanggil dan project room,
 *  - memakai izin user yang me-@ AI (tool tulis ditolak kalau user itu
 *    tidak boleh menulis di Projects),
 *  - memvalidasi argumen dengan zod,
 *  - mencatat aksi tulis ke audit log dan memberi notifikasi ke orang yang
 *    terdampak.
 * Tidak ada tool untuk finance, HRIS, role, user, atau pengaturan — AI
 * sengaja tidak bisa menyentuhnya.
 */

export class ToolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolError'
  }
}

export type AiToolContext = {
  tenant: TenantContext
  /** User yang me-@ AI — AI bertindak atas nama dan sebatas izin orang ini. */
  user: AuthUser
  room: RoomAccess
  canWrite: boolean
  audit: (
    action: string,
    recordId: string | null,
    values: { oldValues?: Record<string, unknown> | null; newValues?: Record<string, unknown> | null },
  ) => Promise<void>
}

export type ToolDefinition = {
  name: string
  description: string
  kind: 'read' | 'write'
  /** JSON Schema yang dikirim ke model. */
  parameters: Record<string, unknown>
  /** Validasi argumen di server — model tidak pernah dipercaya. */
  schema: z.ZodType
  run: (args: any, ctx: AiToolContext) => Promise<unknown>
}

const uuidSchema = z.string().uuid()
const titleSchema = z.string().trim().min(1).max(255)

function parseDueDate(value: string | undefined): Date | null {
  if (!value) return null
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) throw new ToolError(`dueDate "${value}" bukan tanggal yang valid (pakai ISO, mis. 2026-12-31)`)
  return d
}

async function roomProject(ctx: AiToolContext) {
  const project = await db.query.projects.findFirst({
    where: and(
      eq(projects.id, ctx.room.projectId),
      eq(projects.tenantId, ctx.tenant.tenantId),
      isNull(projects.deletedAt),
    ),
    columns: {
      id: true, tenantId: true, name: true, status: true, priority: true,
      startDate: true, endDate: true, description: true, projectManagerId: true,
    },
  })
  if (!project) throw new ToolError('Project tidak ditemukan')
  return project
}

async function taskInProject(projectId: string, taskId: string) {
  const task = await db.query.tasks.findFirst({
    where: and(eq(tasks.id, taskId), eq(tasks.projectId, projectId), isNull(tasks.deletedAt)),
  })
  if (!task) throw new ToolError('Task tidak ditemukan di project ini')
  return task
}

async function columnsOf(projectId: string) {
  return db
    .select()
    .from(kanbanColumns)
    .where(eq(kanbanColumns.projectId, projectId))
    .orderBy(asc(kanbanColumns.position))
}

async function columnByName(projectId: string, name?: string) {
  const cols = await columnsOf(projectId)
  if (cols.length === 0) throw new ToolError('Project ini belum punya kolom kanban')
  if (!name?.trim()) return cols[0]
  const wanted = name.trim().toLowerCase()
  const found = cols.find((c) => c.name.toLowerCase() === wanted)
  if (!found) {
    throw new ToolError(`Kolom "${name}" tidak ada. Kolom yang tersedia: ${cols.map((c) => c.name).join(', ')}`)
  }
  return found
}

/** Nama-nama assignee untuk beberapa task sekaligus. */
async function assigneeNamesByTask(taskIds: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>()
  if (taskIds.length === 0) return map
  const rows = await db
    .select({ taskId: taskAssignees.taskId, fullName: users.fullName, email: users.email })
    .from(taskAssignees)
    .innerJoin(users, eq(users.id, taskAssignees.userId))
    .where(inArray(taskAssignees.taskId, taskIds))
  for (const r of rows) {
    const list = map.get(r.taskId) ?? []
    list.push(r.fullName?.trim() || r.email)
    map.set(r.taskId, list)
  }
  return map
}

function displayName(user: { fullName: string | null; email: string }): string {
  return user.fullName?.trim() || user.email
}

/** Assignee baru hanya boleh peserta room — validasi terhadap whitelist server. */
async function assertAssignable(ctx: AiToolContext, userIds: string[]) {
  const participants = await listParticipants(ctx.room)
  const allowed = new Set(participants.map((p) => p.userId))
  const rejected = userIds.filter((id) => !allowed.has(id))
  if (rejected.length > 0) {
    throw new ToolError(
      'Hanya peserta project / assignee yang bisa ditugaskan. Lihat daftar peserta lewat get_project_overview.',
    )
  }
  return participants
}

const doneGateMessage = (task: { taskType: string; channels: string[]; channelLinks: Record<string, string> }) => {
  if (task.taskType !== 'social_media') return null
  const links = task.channelLinks ?? {}
  const missing = (task.channels ?? []).filter((ch) => !(links[ch] ?? '').trim())
  return `Task social media tidak bisa pindah ke Done sebelum link konten tiap channel terisi${missing.length ? ` (kurang: ${missing.join(', ')})` : ' (belum ada channel)'}.`
}

export const AI_TOOLS: ToolDefinition[] = [
  {
    name: 'get_project_overview',
    kind: 'read',
    description:
      'Ringkasan project tempat chat ini berada: status, tanggal, kolom kanban beserta jumlah task, dan daftar peserta (beserta format @mention yang benar). Panggil ini dulu untuk mengenal konteks.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    schema: z.object({}),
    run: async (_args, ctx) => {
      const project = await roomProject(ctx)
      const cols = await columnsOf(project.id)
      const taskRows = await db
        .select({ columnId: tasks.columnId })
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), isNull(tasks.deletedAt)))
      const countByColumn = new Map<string, number>()
      for (const t of taskRows) countByColumn.set(t.columnId, (countByColumn.get(t.columnId) ?? 0) + 1)
      const participants = await listParticipants(ctx.room)
      return {
        project: {
          id: project.id,
          name: project.name,
          status: project.status,
          priority: project.priority,
          startDate: project.startDate,
          endDate: project.endDate,
          description: project.description ? clampText(project.description, 1000) : null,
        },
        room: ctx.room.taskId ? { taskId: ctx.room.taskId, taskTitle: ctx.room.taskTitle } : { type: 'project chat' },
        columns: cols.map((c) => ({ name: c.name, taskCount: countByColumn.get(c.id) ?? 0 })),
        participants: participants.map((p) => ({
          userId: p.userId,
          name: p.fullName,
          role: p.role,
          mention: userMentionToken(p.userId, p.fullName),
        })),
      }
    },
  },

  {
    name: 'list_tasks',
    kind: 'read',
    description: 'Daftar task di project ini. Bisa difilter per nama kolom atau assignee. Maksimal 30 task.',
    parameters: {
      type: 'object',
      properties: {
        column: { type: 'string', description: 'Nama kolom kanban persis (mis. "To Do", "In Progress", "Done")' },
        assignedToUserId: { type: 'string', format: 'uuid' },
        limit: { type: 'integer', minimum: 1, maximum: 30 },
      },
      additionalProperties: false,
    },
    schema: z.object({
      column: z.string().max(100).optional(),
      assignedToUserId: uuidSchema.optional(),
      limit: z.number().int().min(1).max(30).default(30),
    }),
    run: async (raw, ctx) => {
      const args = raw as { column?: string; assignedToUserId?: string; limit?: number }
      const project = await roomProject(ctx)
      const conditions = [eq(tasks.projectId, project.id), isNull(tasks.deletedAt)]
      if (args.column) {
        const col = await columnByName(project.id, args.column)
        conditions.push(eq(tasks.columnId, col.id))
      }
      if (args.assignedToUserId) {
        const assigned = await db
          .select({ taskId: taskAssignees.taskId })
          .from(taskAssignees)
          .where(eq(taskAssignees.userId, args.assignedToUserId))
        conditions.push(inArray(tasks.id, assigned.map((a) => a.taskId)))
      }
      const cols = await columnsOf(project.id)
      const colName = new Map(cols.map((c) => [c.id, c.name]))
      const rows = await db
        .select({
          id: tasks.id, title: tasks.title, columnId: tasks.columnId, priority: tasks.priority,
          dueDate: tasks.dueDate, taskType: tasks.taskType, createdAt: tasks.createdAt,
        })
        .from(tasks)
        .where(and(...conditions))
        .orderBy(desc(tasks.createdAt))
        .limit(args.limit ?? 30)
      const names = await assigneeNamesByTask(rows.map((r) => r.id))
      const now = Date.now()
      return {
        tasks: rows.map((r) => ({
          taskId: r.id,
          title: r.title,
          column: colName.get(r.columnId) ?? '?',
          priority: r.priority,
          dueDate: r.dueDate?.toISOString() ?? null,
          overdue: Boolean(r.dueDate && r.dueDate.getTime() < now && !/done/i.test(colName.get(r.columnId) ?? '')),
          taskType: r.taskType,
          assignees: names.get(r.id) ?? [],
        })),
      }
    },
  },

  {
    name: 'get_task_detail',
    kind: 'read',
    description: 'Detail satu task di project ini: deskripsi, assignee, tanggal, dan 10 komentar terakhir.',
    parameters: {
      type: 'object',
      properties: { taskId: { type: 'string', format: 'uuid' } },
      required: ['taskId'],
      additionalProperties: false,
    },
    schema: z.object({ taskId: uuidSchema }),
    run: async (raw, ctx) => {
      const args = raw as { taskId: string }
      const project = await roomProject(ctx)
      const task = await taskInProject(project.id, args.taskId)
      const cols = await columnsOf(project.id)
      const names = await assigneeNamesByTask([task.id])
      const comments = await db
        .select({ comment: taskComments.comment, createdAt: taskComments.createdAt, fullName: users.fullName, email: users.email })
        .from(taskComments)
        .innerJoin(users, eq(users.id, taskComments.userId))
        .where(eq(taskComments.taskId, task.id))
        .orderBy(desc(taskComments.createdAt))
        .limit(10)
      return {
        taskId: task.id,
        title: task.title,
        description: task.description ? clampText(task.description, 2000) : null,
        column: cols.find((c) => c.id === task.columnId)?.name ?? '?',
        priority: task.priority,
        dueDate: task.dueDate?.toISOString() ?? null,
        taskType: task.taskType,
        assignees: names.get(task.id) ?? [],
        recentComments: comments.map((cm) => ({
          author: cm.fullName?.trim() || cm.email,
          at: cm.createdAt.toISOString(),
          comment: cm.comment ? clampText(cm.comment, 500) : null,
        })),
      }
    },
  },

  {
    name: 'create_task',
    kind: 'write',
    description: 'Membuat task baru di project ini. Wajib judul; kolom, prioritas, due date, dan assignee opsional.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        description: { type: 'string' },
        column: { type: 'string', description: 'Nama kolom kanban. Kosong = kolom pertama.' },
        priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
        dueDate: { type: 'string', description: 'ISO date/time, mis. 2026-12-31' },
        assigneeUserIds: {
          type: 'array',
          items: { type: 'string', format: 'uuid' },
          maxItems: 10,
          description: 'userId peserta (dari get_project_overview) yang dikerjakan task ini',
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
    schema: z.object({
      title: titleSchema,
      description: z.string().max(4000).optional(),
      column: z.string().max(100).optional(),
      priority: z.enum(['low', 'medium', 'high', 'urgent']).default('medium'),
      dueDate: z.string().max(40).optional(),
      assigneeUserIds: z.array(uuidSchema).max(10).optional(),
    }),
    run: async (raw, ctx) => {
      const args = raw as {
        title: string; description?: string; column?: string; priority: 'low' | 'medium' | 'high' | 'urgent'
        dueDate?: string; assigneeUserIds?: string[]
      }
      const project = await roomProject(ctx)
      const column = await columnByName(project.id, args.column)
      const assignees = [...new Set(args.assigneeUserIds ?? [])].slice(0, 10)
      if (assignees.length > 0) await assertAssignable(ctx, assignees)

      const [task] = await db
        .insert(tasks)
        .values({
          tenantId: project.tenantId,
          projectId: project.id,
          columnId: column.id,
          title: args.title,
          description: args.description ?? null,
          priority: args.priority,
          taskType: 'general',
          dueDate: parseDueDate(args.dueDate),
          createdBy: ctx.user.id,
          assignedTo: assignees[0] ?? null,
        })
        .returning()
      if (assignees.length > 0) {
        await db.insert(taskAssignees).values(assignees.map((userId) => ({ tenantId: task.tenantId, taskId: task.id, userId })))
      }

      const author = displayName(ctx.user)
      const targets = assignees.filter((id) => id !== ctx.user.id)
      if (targets.length > 0) {
        await addNotifications(
          targets.map((userId) => ({
            userId,
            title: `${author} menugaskan Anda: "${task.title}"`,
            message: `Dibuat lewat Ranpo AI di ${roomLabel(ctx.room)}`,
            type: 'task_assigned',
            tenantId: ctx.tenant.tenantId,
            module: 'projects',
            recordId: task.id,
            actionUrl: chatActionUrl(project.id, task.id),
          })),
        )
      }
      await ctx.audit('ai.task.create', task.id, {
        newValues: { title: task.title, column: column.name, priority: task.priority, dueDate: args.dueDate ?? null, assigneeUserIds: assignees },
      })
      return { taskId: task.id, title: task.title, column: column.name, priority: task.priority, dueDate: args.dueDate ?? null, assigneeUserIds: assignees }
    },
  },

  {
    name: 'update_task',
    kind: 'write',
    description: 'Mengubah task yang sudah ada di project ini: judul, deskripsi, kolom, prioritas, atau due date.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', format: 'uuid' },
        title: { type: 'string' },
        description: { type: 'string' },
        column: { type: 'string', description: 'Nama kolom kanban tujuan' },
        priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
        dueDate: { type: 'string', description: 'ISO date/time baru' },
        clearDueDate: { type: 'boolean', description: 'true untuk menghapus due date' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    schema: z.object({
      taskId: uuidSchema,
      title: titleSchema.optional(),
      description: z.string().max(4000).nullable().optional(),
      column: z.string().max(100).optional(),
      priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
      dueDate: z.string().max(40).optional(),
      clearDueDate: z.boolean().optional(),
    }),
    run: async (raw, ctx) => {
      const args = raw as {
        taskId: string; title?: string; description?: string | null; column?: string
        priority?: 'low' | 'medium' | 'high' | 'urgent'; dueDate?: string; clearDueDate?: boolean
      }
      const project = await roomProject(ctx)
      const task = await taskInProject(project.id, args.taskId)
      const cols = await columnsOf(project.id)
      const oldColumn = cols.find((c) => c.id === task.columnId)?.name ?? '?'

      let columnId = task.columnId
      let newColumn = oldColumn
      if (args.column) {
        const col = await columnByName(project.id, args.column)
        if (col.name.toLowerCase() === 'done') {
          // Gate yang sama dengan geser kartu di kanban — AI tidak boleh melewatkannya.
          const gate = doneGateMessage(task)
          if (gate) throw new ToolError(gate)
        }
        columnId = col.id
        newColumn = col.name
      }

      const dueDate = args.clearDueDate ? null : parseDueDate(args.dueDate)
      const patch = {
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.column ? { columnId } : {}),
        ...(args.priority ? { priority: args.priority } : {}),
        ...(args.clearDueDate || args.dueDate ? { dueDate } : {}),
      }
      if (Object.keys(patch).length === 0) throw new ToolError('Tidak ada perubahan yang diminta')

      const [updated] = await db
        .update(tasks)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(tasks.id, task.id))
        .returning()

      const newValues = {
        title: updated.title,
        column: newColumn,
        priority: updated.priority,
        dueDate: updated.dueDate?.toISOString() ?? null,
      }
      await ctx.audit('ai.task.update', task.id, {
        oldValues: { title: task.title, column: oldColumn, priority: task.priority, dueDate: task.dueDate?.toISOString() ?? null },
        newValues,
      })
      return { taskId: task.id, ...newValues }
    },
  },

  {
    name: 'assign_task',
    kind: 'write',
    description:
      'Menugaskan orang ke sebuah task. mode "add" menambah assignee, mode "replace" mengganti seluruh assignee. Hanya peserta project yang boleh.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', format: 'uuid' },
        userIds: { type: 'array', items: { type: 'string', format: 'uuid' }, minItems: 1, maxItems: 10 },
        mode: { type: 'string', enum: ['add', 'replace'] },
      },
      required: ['taskId', 'userIds', 'mode'],
      additionalProperties: false,
    },
    schema: z.object({
      taskId: uuidSchema,
      userIds: z.array(uuidSchema).min(1).max(10),
      mode: z.enum(['add', 'replace']),
    }),
    run: async (raw, ctx) => {
      const args = raw as { taskId: string; userIds: string[]; mode: 'add' | 'replace' }
      const project = await roomProject(ctx)
      const task = await taskInProject(project.id, args.taskId)
      const userIds = [...new Set(args.userIds)].slice(0, 10)
      const participants = await assertAssignable(ctx, userIds)

      const existing = await db
        .select({ userId: taskAssignees.userId })
        .from(taskAssignees)
        .where(eq(taskAssignees.taskId, task.id))
      const existingIds = existing.map((e) => e.userId)

      if (args.mode === 'replace') {
        await db.delete(taskAssignees).where(eq(taskAssignees.taskId, task.id))
      }
      const added = args.mode === 'replace' ? userIds : userIds.filter((id) => !existingIds.includes(id))
      if (added.length > 0) {
        await db
          .insert(taskAssignees)
          .values(added.map((userId) => ({ tenantId: task.tenantId, taskId: task.id, userId })))
          .onConflictDoNothing()
      }

      const finalIds = args.mode === 'replace' ? userIds : [...existingIds, ...added]
      await db
        .update(tasks)
        .set({ assignedTo: finalIds[0] ?? null, updatedAt: new Date() })
        .where(eq(tasks.id, task.id))

      const nameOf = new Map(participants.map((p) => [p.userId, p.fullName]))
      const targets = added.filter((id) => id !== ctx.user.id)
      if (targets.length > 0) {
        const author = displayName(ctx.user)
        await addNotifications(
          targets.map((userId) => ({
            userId,
            title: `${author} menugaskan Anda ke: "${task.title}"`,
            message: `Diubah lewat Ranpo AI di ${roomLabel(ctx.room)}`,
            type: 'task_assigned',
            tenantId: ctx.tenant.tenantId,
            module: 'projects',
            recordId: task.id,
            actionUrl: chatActionUrl(project.id, task.id),
          })),
        )
      }
      await ctx.audit('ai.task.assign', task.id, {
        oldValues: { assigneeUserIds: existingIds },
        newValues: { assigneeUserIds: finalIds },
      })
      return { taskId: task.id, title: task.title, assignees: finalIds.map((id) => nameOf.get(id) ?? id), added: added.map((id) => nameOf.get(id) ?? id) }
    },
  },
]

/** Definisi format OpenAI function-calling. */
export function toChatToolDefs(defs: ToolDefinition[]) {
  return defs.map((d) => ({
    type: 'function' as const,
    function: { name: d.name, description: d.description, parameters: d.parameters },
  }))
}

/** Tool yang boleh dipakai pada run ini: tulis hanya kalau user pemohon boleh menulis. */
export function toolsFor(ctx: Pick<AiToolContext, 'canWrite'>): ToolDefinition[] {
  return AI_TOOLS.filter((t) => t.kind === 'read' || ctx.canWrite)
}

export type ToolOutcome = { ok: true; result: unknown } | { ok: false; error: string }

/**
 * Jalankan satu tool call. Semua kegagalan dikembalikan ke model sebagai
 * `{ error }` — model boleh memperbaiki argumennya, tapi tidak pernah bisa
 * melewati validasi.
 */
export async function executeTool(call: { name: string; arguments: string }, ctx: AiToolContext): Promise<ToolOutcome> {
  const def = AI_TOOLS.find((t) => t.name === call.name)
  if (!def || (def.kind === 'write' && !ctx.canWrite)) {
    return { ok: false, error: `Tool "${call.name}" tidak tersedia untuk user ini` }
  }
  let raw: unknown
  try {
    raw = call.arguments ? JSON.parse(call.arguments) : {}
  } catch {
    return { ok: false, error: 'Argumen tool bukan JSON yang valid' }
  }
  const parsed = def.schema.safeParse(raw)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
    return { ok: false, error: `Argumen tidak valid — ${issues}` }
  }
  try {
    return { ok: true, result: await def.run(parsed.data, ctx) }
  } catch (err) {
    if (err instanceof ToolError) return { ok: false, error: err.message }
    console.error('[ai] tool failed', call.name, err)
    return { ok: false, error: 'Tool gagal dijalankan di server' }
  }
}
