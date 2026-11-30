import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Folder penyimpanan gambar lokal. Bisa diganti R2/S3 later tanpa ubah kontrak API. */
export const UPLOAD_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../uploads')
/** Parent dari folder uploads — dipakai serveStatic (path sudah termasuk `/uploads/`). */
export const UPLOAD_BASE = path.dirname(UPLOAD_ROOT)
