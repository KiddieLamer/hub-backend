import { and, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '../db'
import {
  projects,
  tasks,
  projectMembers,
  taskAssignees,
  tenantMembers,
  users,
} from '../db/schema'
import type { AuthUser } from '../middleware/auth'
import type { TenantContext } from '../middleware/tenant'
import { notDeletedUser } from './user-scope'

/** Room = (projectId, taskId?). taskId kosong → room project. */
export type RoomRef = { projectId: string; taskId?: string | null }

export type Participant = {
  userId: string
  fullName: string
  avatarUrl: string | null
  role: 'manager' | 'member' | 'assignee'
}

export type RoomAccess = {
  projectId: string
  projectName: string
  taskId: string | null
  taskTitle: string | null
  tenantId: string
  /** Owner/admin company, hub-admin, atau project manager. */
  isAdmin: boolean
  isMember: boolean
  isAssignee: boolean
  canRead: boolean
}

/** Error akses room dengan HTTP code siap pakai. */
export class RoomAccessError extends Error {
  constructor(public status: 400 | 403 | 404, message: string) {
    super(message)
    this.name = 'RoomAccessError'
  }
}

const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)

/**
 * Aturan yang sama dengan `requireModuleAccess` ('projects:read'/'projects:write'):
 * hub-admin, owner dan admin company bypass; selain itu cek permission tenant.
 * AI memakai ini supaya tidak pernah lebih berhak dari user yang me-@ dia.
 */
export function hasProjectPermission(
  user: AuthUser,
  tenant: TenantContext,
  permission: 'projects:read' | 'projects:write',
): boolean {
  if (
    user.platformRole === 'hub-admin' ||
    tenant.tenantRole === 'hub-admin' ||
    tenant.tenantRole === 'owner' ||
    tenant.tenantRole === 'admin'
  ) {
    return true
  }
  return user.permissions.includes(permission)
}

/**
 * Resolve room + hitung akses pemanggil.
 *
 * Aturan (keputusan produk): room project = member project; room task =
 * assignee task + member project. Owner/admin company, hub-admin dan project
 * manager selalu boleh. Room selalu dibatasi ke tenant pemanggil — project
 * dari tenant lain tidak pernah ketemu (404).
 */
export async function resolveRoom(
  tenant: TenantContext,
  user: AuthUser,
  ref: { projectId?: string; taskId?: string | null },
): Promise<RoomAccess> {
  if (tenant.tenantId === '*') {
    throw new RoomAccessError(400, 'Pilih company terlebih dahulu')
  }
  if (!ref.projectId || !isUuid(ref.projectId)) {
    throw new RoomAccessError(400, 'projectId tidak valid')
  }
  if (ref.taskId && !isUuid(ref.taskId)) {
    throw new RoomAccessError(400, 'taskId tidak valid')
  }

  const project = await db.query.projects.findFirst({
    where: and(
      eq(projects.id, ref.projectId),
      eq(projects.tenantId, tenant.tenantId),
      isNull(projects.deletedAt),
    ),
    columns: { id: true, name: true, tenantId: true, projectManagerId: true },
  })
  if (!project) throw new RoomAccessError(404, 'Project not found')

  let task: { id: string; title: string; assignedTo: string | null } | null = null
  if (ref.taskId) {
    task = (await db.query.tasks.findFirst({
      where: and(eq(tasks.id, ref.taskId), eq(tasks.projectId, project.id), isNull(tasks.deletedAt)),
      columns: { id: true, title: true, assignedTo: true },
    })) ?? null
    if (!task) throw new RoomAccessError(404, 'Task not found')
  }

  const isAdmin =
    user.platformRole === 'hub-admin' ||
    tenant.tenantRole === 'hub-admin' ||
    tenant.tenantRole === 'owner' ||
    tenant.tenantRole === 'admin' ||
    project.projectManagerId === user.id

  let isMember = isAdmin && project.projectManagerId === user.id
  let isAssignee = task !== null && task.assignedTo === user.id
  if (!isMember) {
    const membership = await db.query.projectMembers.findFirst({
      where: and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, user.id)),
      columns: { userId: true },
    })
    isMember = Boolean(membership)
  }
  if (task && !isAssignee) {
    const assignment = await db.query.taskAssignees.findFirst({
      where: and(eq(taskAssignees.taskId, task.id), eq(taskAssignees.userId, user.id)),
      columns: { userId: true },
    })
    isAssignee = Boolean(assignment)
  }

  return {
    projectId: project.id,
    projectName: project.name,
    taskId: task?.id ?? null,
    taskTitle: task?.title ?? null,
    tenantId: tenant.tenantId,
    isAdmin,
    isMember,
    isAssignee,
    canRead: isAdmin || isMember || isAssignee,
  }
}

/**
 * Orang yang boleh di-@ di room ini (dan muncul di autocomplete): project
 * manager + member project + assignee task, yang masih akun aktif dan anggota
 * tenant. Ini whitelist mention — mention ke luar daftar dibuang jadi teks polos.
 */
export async function listParticipants(
  room: Pick<RoomAccess, 'tenantId' | 'projectId' | 'taskId'>,
): Promise<Participant[]> {
  const memberRows = await db
    .select({ userId: projectMembers.userId, roleInProject: projectMembers.roleInProject })
    .from(projectMembers)
    .where(eq(projectMembers.projectId, room.projectId))

  const assigneeRows = room.taskId
    ? await db
        .select({ userId: taskAssignees.userId })
        .from(taskAssignees)
        .where(eq(taskAssignees.taskId, room.taskId))
    : []

  const project = await db.query.projects.findFirst({
    where: eq(projects.id, room.projectId),
    columns: { projectManagerId: true },
  })
  const task = room.taskId
    ? await db.query.tasks.findFirst({ where: eq(tasks.id, room.taskId), columns: { assignedTo: true } })
    : null

  // Satu user bisa punya beberapa peran; 'manager' > 'assignee' > 'member'.
  const rank = { manager: 0, assignee: 1, member: 2 } as const
  const roleOf = new Map<string, 'manager' | 'member' | 'assignee'>()
  const setRole = (userId: string, role: 'manager' | 'member' | 'assignee') => {
    const cur = roleOf.get(userId)
    if (!cur || rank[role] < rank[cur]) roleOf.set(userId, role)
  }
  if (project?.projectManagerId) setRole(project.projectManagerId, 'manager')
  for (const m of memberRows) setRole(m.userId, 'member')
  for (const a of assigneeRows) setRole(a.userId, 'assignee')
  if (task?.assignedTo) setRole(task.assignedTo, 'assignee')

  const ids = [...roleOf.keys()]
  if (ids.length === 0) return []

  const rows = await db
    .select({
      userId: users.id,
      fullName: users.fullName,
      email: users.email,
      avatarUrl: users.avatarUrl,
    })
    .from(users)
    .innerJoin(tenantMembers, eq(tenantMembers.userId, users.id))
    .where(
      and(
        eq(tenantMembers.tenantId, room.tenantId),
        notDeletedUser,
        eq(users.status, 'active'),
        inArray(users.id, ids),
      ),
    )

  return rows.map((r) => ({
    userId: r.userId,
    fullName: r.fullName?.trim() || r.email,
    avatarUrl: r.avatarUrl,
    role: roleOf.get(r.userId) ?? 'member',
  }))
}

/** Label room untuk notifikasi: "Project" atau "Project · Task". */
export function roomLabel(room: Pick<RoomAccess, 'projectName' | 'taskTitle'>): string {
  return room.taskTitle ? `${room.projectName} · ${room.taskTitle}` : room.projectName
}
