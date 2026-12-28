import { neon } from '@neondatabase/serverless'
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto'
import { compileQuery } from '@/electron/support-query'
import { verifyAdminRequest } from '@/lib/crypto-vault'

const digest = value => createHash('sha256').update(value).digest()
const reply = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })

export async function POST(request) {
  const { action, machine, licenseId, query, code, result, id, status } = await request.json().catch(() => null) || {}
  if (typeof machine !== 'string' || !machine.trim() || machine.length > 128) return reply({ error: 'Select one machine.' }, 400)
  const admin = ['queue', 'history', 'cancel'].includes(action)
  if (admin) {
    const password = process.env.ADMIN_PASSWORD
    if (!password || !verifyAdminRequest(request) ||
        !timingSafeEqual(digest(password), digest(request.headers.get('x-admin-password') || ''))) {
      return reply({ error: 'Sign in with the configured ADMIN_PASSWORD.' }, 403)
    }
  } else if (!['claim', 'finish'].includes(action) || typeof code !== 'string' || !/^[a-f0-9]{48}$/.test(code)) {
    return reply({ error: 'Invalid support request.' }, 400)
  }
  if (!process.env.SUPPORT_DATABASE_URL || !process.env.NEON_DATABASE_URL) return reply({ error: 'Cloud support is not configured.' }, 503)
  try {
    const licenses = neon(process.env.NEON_DATABASE_URL)
    const [target] = await licenses`SELECT id,status FROM system_licenses WHERE machine_id=${machine}`
    if (!target || (admin && target.id !== licenseId) || (['queue','claim'].includes(action) && target.status !== 'active')) {
      return reply({ error: 'Check client identity and activation.' }, 403)
    }
    const sql = neon(process.env.SUPPORT_DATABASE_URL)
    await sql`CREATE TABLE IF NOT EXISTS support_jobs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), machine TEXT NOT NULL, token TEXT UNIQUE NOT NULL,
      statement TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', result TEXT,
      created_at TIMESTAMPTZ DEFAULT now(), claimed_at TIMESTAMPTZ, finished_at TIMESTAMPTZ)`
    if (action === 'history') {
      const jobs = await sql`SELECT id,statement,created_at,claimed_at,finished_at,result,
        CASE WHEN status='pending' AND created_at <= now()-interval '24 hours' THEN 'expired'
             WHEN status='claimed' AND claimed_at < now()-interval '10 minutes' THEN 'result unconfirmed'
             ELSE status END AS status
        FROM support_jobs WHERE machine=${machine} ORDER BY created_at DESC LIMIT 30`
      return reply({ jobs })
    }
    if (action === 'queue') {
      try { compileQuery(query) } catch (err) { return reply({ error: err.message }, 400) }
      const ticket = randomBytes(24).toString('hex')
      await sql`INSERT INTO support_jobs(machine,token,statement) VALUES (${machine},${digest(ticket).toString('hex')},${query})`
      return reply({ code: ticket })
    }
    let rows
    if (action === 'cancel') {
      rows = await sql`UPDATE support_jobs SET status='cancelled',finished_at=now()
        WHERE machine=${machine} AND id=${id} AND status='pending' RETURNING id`
    } else {
      const token = digest(code).toString('hex')
      if (action === 'claim') {
        rows = await sql`UPDATE support_jobs SET status='claimed',claimed_at=now()
          WHERE machine=${machine} AND token=${token} AND status='pending' AND created_at>now()-interval '24 hours'
          RETURNING id,machine,statement AS query`
      } else {
        if (!['completed','declined','failed'].includes(status) || typeof result !== 'string' || result.length > 4096) return reply({error:'Invalid result'},400)
        rows = await sql`UPDATE support_jobs SET status=${status},result=${result},finished_at=now()
          WHERE machine=${machine} AND token=${token} AND id=${id} AND status='claimed' RETURNING id`
      }
    }
    return rows.length ? reply(rows[0]) : reply({ error: 'Wrong client, expired or already used code.' }, 409)
  } catch {
    return reply({ error: 'Support service unavailable. Check job history before retrying.' }, 503)
  }
}
