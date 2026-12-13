import nodemailer from 'nodemailer'

/**
 * Mailer opsional berbasis SMTP (env). Tanpa konfigurasi, pemanggil
 * wajib menolak secara eksplisit (503) — tidak pernah berpura-pura
 * mengirim. Env: SMTP_HOST, SMTP_PORT (587), SMTP_SECURE (true),
 * SMTP_USER, SMTP_PASS, MAIL_FROM.
 */
export function mailerConfigured(): boolean {
  return Boolean(process.env.SMTP_HOST && process.env.MAIL_FROM)
}

export async function sendMail(input: { to: string; subject: string; text: string }): Promise<{ messageId: string }> {
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' }
      : undefined,
  })
  const info = await transporter.sendMail({
    from: process.env.MAIL_FROM,
    to: input.to,
    subject: input.subject,
    text: input.text,
  })
  return { messageId: info.messageId }
}
