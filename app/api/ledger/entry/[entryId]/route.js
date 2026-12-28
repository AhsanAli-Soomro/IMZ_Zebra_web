import { NextResponse } from 'next/server'
import db from '@/lib/db.js'
import { recalculateAccountBalances } from '@/lib/ledger.js'

function validId(value) {
  const id = Number(value)
  return Number.isInteger(id) && id > 0 ? id : null
}

async function getEntry(entryId) {
  const rows = await db.query(
    `SELECT le.id, le.account_id, le.debit, le.credit, la.owner_type
     FROM ledger_entries le
     INNER JOIN ledger_accounts la ON la.id = le.account_id
     WHERE le.id = ? AND le.deleted_at IS NULL`,
    [entryId]
  )
  return rows[0] || null
}

export async function PATCH(request, { params }) {
  try {
    const entryId = validId(params.entryId)
    const body = await request.json()
    const amount = Number(body.amount)
    if (!entryId || !Number.isFinite(amount) || amount < 0) {
      return NextResponse.json({ success: false, message: 'A valid entry and amount are required.' }, { status: 400 })
    }

    const entry = await getEntry(entryId)
    if (!entry) return NextResponse.json({ success: false, message: 'Ledger entry not found.' }, { status: 404 })

    const isDebit = Number(entry.debit || 0) > 0
    const sqlite = db.getConnection()
    sqlite.transaction(() => {
      sqlite.prepare('UPDATE ledger_entries SET debit = ?, credit = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(isDebit ? amount : 0, isDebit ? 0 : amount, entryId)
      sqlite.prepare("UPDATE cash_transactions SET amount = ?, updated_at = CURRENT_TIMESTAMP WHERE reference_type = 'ledger_entry' AND reference_id = ? AND (deleted_at IS NULL OR deleted_at = '')")
        .run(amount, entryId)
      recalculateAccountBalances(sqlite, entry.account_id, entry.owner_type === 'customer' ? 'debit-credit' : 'credit-debit')
    })()

    return NextResponse.json({ success: true, message: 'Ledger entry updated.' })
  } catch (error) {
    return NextResponse.json({ success: false, message: error.message || 'Ledger entry could not be updated.' }, { status: 500 })
  }
}

export async function DELETE(_request, { params }) {
  try {
    const entryId = validId(params.entryId)
    if (!entryId) return NextResponse.json({ success: false, message: 'A valid entry is required.' }, { status: 400 })
    const entry = await getEntry(entryId)
    if (!entry) return NextResponse.json({ success: false, message: 'Ledger entry not found.' }, { status: 404 })

    const sqlite = db.getConnection()
    sqlite.transaction(() => {
      sqlite.prepare('UPDATE ledger_entries SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(entryId)
      sqlite.prepare("UPDATE cash_transactions SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE reference_type = 'ledger_entry' AND reference_id = ?").run(entryId)
      recalculateAccountBalances(sqlite, entry.account_id, entry.owner_type === 'customer' ? 'debit-credit' : 'credit-debit')
    })()

    return NextResponse.json({ success: true, message: 'Ledger entry deleted.' })
  } catch (error) {
    return NextResponse.json({ success: false, message: error.message || 'Ledger entry could not be deleted.' }, { status: 500 })
  }
}
