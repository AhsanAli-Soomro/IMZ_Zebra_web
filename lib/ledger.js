import db from './db.js'
import { localDateString } from './date.js'

function toNumber(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function todayDate() {
  return localDateString()
}

function cleanText(value, fallback = '') {
  if (value === null || value === undefined) return fallback
  const text = String(value).trim()
  return text || fallback
}

function insertLedgerEntry(sqlite, {
  accountId,
  entryDate,
  entryType,
  debit = 0,
  credit = 0,
  description = '',
  notes = '',
  referenceType = null,
  referenceId = null,
  createdBy = null,
}) {
  const result = sqlite.prepare(`
    INSERT INTO ledger_entries (
      account_id,
      entry_date,
      entry_type,
      reference_type,
      reference_id,
      debit,
      credit,
      balance_after,
      description,
      notes,
      created_by,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  `).run(
    accountId,
    entryDate || todayDate(),
    entryType,
    referenceType,
    referenceId,
    debit,
    credit,
    description,
    notes,
    createdBy
  )

  return Number(result.lastInsertRowid || 0)
}

function recalculateAccountBalances(sqlite, accountId, balanceMode = 'debit-credit') {
  const entries = sqlite.prepare(`
    SELECT id, debit, credit
    FROM ledger_entries
    WHERE account_id = ? AND deleted_at IS NULL
    ORDER BY entry_date ASC, id ASC
  `).all(accountId)

  const updateBalance = sqlite.prepare(`
    UPDATE ledger_entries
    SET balance_after = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `)

  let runningBalance = 0

  for (const entry of entries) {
    if (balanceMode === 'credit-debit') {
      runningBalance += toNumber(entry.credit) - toNumber(entry.debit)
    } else {
      runningBalance += toNumber(entry.debit) - toNumber(entry.credit)
    }

    updateBalance.run(runningBalance, entry.id)
  }

  return runningBalance
}

async function getCustomerById(customerId) {
  const rows = await db.query(
    `SELECT * FROM customers WHERE id = ? AND (deleted_at IS NULL OR deleted_at = '') LIMIT 1`,
    [customerId]
  )
  return rows[0] || null
}

async function ensureCustomerLedgerAccount(customerId) {
  const customer = await getCustomerById(customerId)
  if (!customer) {
    throw new Error('Customer not found')
  }

  const existing = await db.query(
    `SELECT * FROM ledger_accounts
     WHERE owner_type = 'customer' AND owner_id = ?
     ORDER BY id ASC
     LIMIT 1`,
    [customerId]
  )

  if (existing.length) return existing[0]

  const accountName =
    customer.full_name ||
    customer.name ||
    customer.customer_name ||
    `Customer ${customerId}`

  const result = await db.query(
    `INSERT INTO ledger_accounts (owner_type, owner_id, account_name, created_at, updated_at)
     VALUES ('customer', ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [customerId, accountName]
  )

  const inserted = await db.query(
    `SELECT * FROM ledger_accounts WHERE id = ? LIMIT 1`,
    [result.insertId]
  )

  return inserted[0]
}

async function getSupplierById(supplierId) {
  const rows = await db.query(
    `SELECT * FROM suppliers WHERE id = ? AND (deleted_at IS NULL OR deleted_at = '') LIMIT 1`,
    [supplierId]
  )
  return rows[0] || null
}

async function ensureSupplierLedgerAccount(supplierId) {
  const supplier = await getSupplierById(supplierId)
  if (!supplier) {
    throw new Error('Supplier not found')
  }

  const existing = await db.query(
    `SELECT * FROM ledger_accounts
     WHERE owner_type = 'supplier' AND owner_id = ?
     ORDER BY id ASC
     LIMIT 1`,
    [supplierId]
  )

  if (existing.length) return existing[0]

  const accountName =
    supplier.company_name ||
    supplier.name ||
    supplier.supplier_name ||
    `Supplier ${supplierId}`

  const result = await db.query(
    `INSERT INTO ledger_accounts (owner_type, owner_id, account_name, created_at, updated_at)
     VALUES ('supplier', ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [supplierId, accountName]
  )

  const inserted = await db.query(
    `SELECT * FROM ledger_accounts WHERE id = ? LIMIT 1`,
    [result.insertId]
  )

  return inserted[0]
}

async function getLedgerAccountByCustomer(customerId) {
  await ensureCustomerLedgerAccount(customerId)

  const rows = await db.query(
    `SELECT * FROM ledger_accounts
     WHERE owner_type = 'customer' AND owner_id = ?
     ORDER BY id ASC
     LIMIT 1`,
    [customerId]
  )

  return rows[0] || null
}

async function getLedgerAccountBySupplier(supplierId) {
  await ensureSupplierLedgerAccount(supplierId)

  const rows = await db.query(
    `SELECT * FROM ledger_accounts
     WHERE owner_type = 'supplier' AND owner_id = ?
     ORDER BY id ASC
     LIMIT 1`,
    [supplierId]
  )

  return rows[0] || null
}

async function getAccountTotals(accountId) {
  const rows = await db.query(
    `SELECT
        COALESCE(SUM(debit), 0) AS total_debit,
        COALESCE(SUM(credit), 0) AS total_credit,
        COALESCE(SUM(debit), 0) - COALESCE(SUM(credit), 0) AS balance
     FROM ledger_entries
     WHERE account_id = ? AND deleted_at IS NULL`,
    [accountId]
  )

  return rows[0] || {
    total_debit: 0,
    total_credit: 0,
    balance: 0,
  }
}

async function createLedgerEntry({
  customerId,
  entryDate,
  entryType,
  debit = 0,
  credit = 0,
  description = '',
  notes = '',
  referenceType = null,
  referenceId = null,
  createdBy = null,
}) {
  const account = await ensureCustomerLedgerAccount(customerId)
  if (!account) throw new Error('Ledger account not found')

  const safeDebit = toNumber(debit, 0)
  const safeCredit = toNumber(credit, 0)

  if (safeDebit <= 0 && safeCredit <= 0) {
    throw new Error('Debit or credit amount required')
  }

  if (safeDebit > 0 && safeCredit > 0) {
    throw new Error('Only one side allowed: debit or credit')
  }

  const sqlite = db.getConnection()
  let entryId = 0
  let balanceAfter = 0

  const tx = sqlite.transaction(() => {
    entryId = insertLedgerEntry(sqlite, {
      accountId: account.id,
      entryDate: entryDate || todayDate(),
      entryType,
      debit: safeDebit,
      credit: safeCredit,
      description,
      notes,
      referenceType,
      referenceId,
      createdBy,
    })

    recalculateAccountBalances(sqlite, account.id)

    balanceAfter = toNumber(
      sqlite.prepare(`SELECT balance_after FROM ledger_entries WHERE id = ?`).get(entryId)
        ?.balance_after,
      0
    )
  })

  tx()

  return {
    success: true,
    entryId,
    balanceAfter,
  }
}

async function createSupplierLedgerEntry({
  supplierId,
  entryDate,
  entryType,
  debit = 0,
  credit = 0,
  description = '',
  notes = '',
  referenceType = null,
  referenceId = null,
  createdBy = null,
}) {
  const account = await ensureSupplierLedgerAccount(supplierId)
  if (!account) throw new Error('Supplier ledger account not found')

  const safeDebit = toNumber(debit, 0)
  const safeCredit = toNumber(credit, 0)

  if (safeDebit <= 0 && safeCredit <= 0) {
    throw new Error('Debit or credit amount required')
  }

  if (safeDebit > 0 && safeCredit > 0) {
    throw new Error('Only one side allowed: debit or credit')
  }

  const sqlite = db.getConnection()
  let entryId = 0
  let balanceAfter = 0

  const tx = sqlite.transaction(() => {
    entryId = insertLedgerEntry(sqlite, {
      accountId: account.id,
      entryDate: entryDate || todayDate(),
      entryType,
      debit: safeDebit,
      credit: safeCredit,
      description,
      notes,
      referenceType,
      referenceId,
      createdBy,
    })

    recalculateAccountBalances(sqlite, account.id, 'credit-debit')

    balanceAfter = toNumber(
      sqlite.prepare(`SELECT balance_after FROM ledger_entries WHERE id = ?`).get(entryId)
        ?.balance_after,
      0
    )
  })

  tx()

  return {
    success: true,
    entryId,
    balanceAfter,
  }
}

async function receiveCustomerPayment({
  customerId,
  amount,
  entryDate,
  notes = '',
  createdBy = null,
  paymentMethod = 'cash',
  sourceOfPayment = 'Customer',
  bankAccountId = null,
}) {
  const safeAmount = toNumber(amount, 0)
  if (safeAmount <= 0) {
    throw new Error('Valid payment amount required')
  }

  const account = await ensureCustomerLedgerAccount(customerId)
  if (!account) throw new Error('Ledger account not found')

  const sqlite = db.getConnection()
  let entryId = 0
  let balanceAfter = 0

  const tx = sqlite.transaction(() => {
    entryId = insertLedgerEntry(sqlite, {
      accountId: account.id,
      entryDate: entryDate || todayDate(),
      entryType: 'payment_received',
      debit: 0,
      credit: safeAmount,
      description: 'Customer payment received',
      notes,
      referenceType: 'payment',
      referenceId: null,
      createdBy,
    })

    if (bankAccountId) {
      const bankAccount = sqlite.prepare(`
        SELECT * FROM bank_accounts
        WHERE id = ? AND status = 'Active'
          AND (deleted_at IS NULL OR deleted_at = '')
      `).get(bankAccountId)

      if (!bankAccount) throw new Error('Selected bank account not found')

      const bankBalance = toNumber(bankAccount.current_balance) + safeAmount
      sqlite.prepare(`
        UPDATE bank_accounts
        SET current_balance = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(bankBalance, bankAccountId)

      sqlite.prepare(`
        INSERT INTO bank_transactions (
          account_id, tx_date, tx_type, amount, balance_after,
          reference_type, reference_id, description, notes, created_by,
          created_at, updated_at
        ) VALUES (?, ?, 'deposit', ?, ?, 'ledger_entry', ?, ?, ?, ?,
          CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `).run(
        bankAccountId,
        entryDate || todayDate(),
        safeAmount,
        bankBalance,
        entryId,
        'Customer payment received',
        notes,
        createdBy
      )
    }

    sqlite.prepare(`
      INSERT INTO cash_transactions (
        tx_date,
        tx_type,
        category,
        reference_type,
        reference_id,
        amount,
        payment_method,
        source_of_payment,
        description,
        notes,
        created_by,
        created_at,
        updated_at
      ) VALUES (?, 'in', 'customer_payment', 'ledger_entry', ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(
      entryDate || todayDate(),
      entryId,
      safeAmount,
      paymentMethod,
      sourceOfPayment,
      'Customer payment received',
      notes,
      createdBy
    )

    sqlite.prepare(`
      INSERT INTO audit_logs (
        action,
        entity_type,
        entity_id,
        details,
        created_by,
        created_at
      ) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    `).run(
      'create',
      'ledger_entries',
      entryId,
      JSON.stringify({
        customerId,
        entryType: 'payment_received',
        amount: safeAmount,
      }),
      createdBy
    )

    recalculateAccountBalances(sqlite, account.id)

    balanceAfter = toNumber(
      sqlite.prepare(`SELECT balance_after FROM ledger_entries WHERE id = ?`).get(entryId)
        ?.balance_after,
      0
    )
  })

  tx()

  return {
    success: true,
    entryId,
    balanceAfter,
  }
}

async function paySupplier({
  supplierId,
  amount,
  entryDate,
  notes = '',
  createdBy = null,
  paymentMethod = 'cash',
  sourceOfPayment = 'Business',
  referenceType = 'payment',
  referenceId = null,
  description = 'Supplier payment paid',
  bankAccountId = null,
}) {
  const safeAmount = toNumber(amount, 0)
  if (safeAmount <= 0) {
    throw new Error('Valid payment amount required')
  }

  const account = await ensureSupplierLedgerAccount(supplierId)
  if (!account) throw new Error('Supplier ledger account not found')

  const sqlite = db.getConnection()
  let entryId = 0
  let balanceAfter = 0

  const tx = sqlite.transaction(() => {
    entryId = insertLedgerEntry(sqlite, {
      accountId: account.id,
      entryDate: entryDate || todayDate(),
      entryType: 'supplier_payment',
      debit: safeAmount,
      credit: 0,
      description,
      notes,
      referenceType,
      referenceId,
      createdBy,
    })

    if (bankAccountId) {
      const bankAccount = sqlite.prepare(`
        SELECT * FROM bank_accounts
        WHERE id = ? AND status = 'Active'
          AND (deleted_at IS NULL OR deleted_at = '')
      `).get(bankAccountId)

      if (!bankAccount) throw new Error('Selected bank account not found')
      if (toNumber(bankAccount.current_balance) < safeAmount) {
        throw new Error('The selected bank account has insufficient balance.')
      }

      const bankBalance = toNumber(bankAccount.current_balance) - safeAmount
      sqlite.prepare(`
        UPDATE bank_accounts
        SET current_balance = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(bankBalance, bankAccountId)

      sqlite.prepare(`
        INSERT INTO bank_transactions (
          account_id, tx_date, tx_type, amount, balance_after,
          reference_type, reference_id, description, notes, created_by,
          created_at, updated_at
        ) VALUES (?, ?, 'withdrawal', ?, ?, 'ledger_entry', ?, ?, ?, ?,
          CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `).run(
        bankAccountId,
        entryDate || todayDate(),
        safeAmount,
        bankBalance,
        entryId,
        description,
        notes,
        createdBy
      )
    }

    sqlite.prepare(`
      INSERT INTO cash_transactions (
        tx_date,
        tx_type,
        category,
        reference_type,
        reference_id,
        amount,
        payment_method,
        source_of_payment,
        description,
        notes,
        created_by,
        created_at,
        updated_at
      ) VALUES (?, 'out', 'supplier_payment', 'ledger_entry', ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(
      entryDate || todayDate(),
      entryId,
      safeAmount,
      paymentMethod,
      sourceOfPayment,
      description,
      notes,
      createdBy
    )

    recalculateAccountBalances(sqlite, account.id, 'credit-debit')

    balanceAfter = toNumber(
      sqlite.prepare(`SELECT balance_after FROM ledger_entries WHERE id = ?`).get(entryId)
        ?.balance_after,
      0
    )
  })

  tx()

  return {
    success: true,
    entryId,
    balanceAfter,
  }
}

async function addSupplierDebit({
  supplierId,
  amount,
  entryDate,
  notes = '',
  createdBy = null,
  entryType = 'supplier_adjustment_debit',
  description = 'Manual supplier debit entry',
}) {
  const safeAmount = toNumber(amount, 0)
  if (safeAmount <= 0) {
    throw new Error('Valid debit amount required')
  }

  return createSupplierLedgerEntry({
    supplierId,
    entryDate: entryDate || todayDate(),
    entryType,
    debit: safeAmount,
    credit: 0,
    description,
    notes,
    createdBy,
  })
}

async function addSupplierCredit({
  supplierId,
  amount,
  entryDate,
  notes = '',
  createdBy = null,
  entryType = 'supplier_adjustment_credit',
  description = 'Manual supplier credit entry',
}) {
  const safeAmount = toNumber(amount, 0)
  if (safeAmount <= 0) {
    throw new Error('Valid credit amount required')
  }

  return createSupplierLedgerEntry({
    supplierId,
    entryDate: entryDate || todayDate(),
    entryType,
    debit: 0,
    credit: safeAmount,
    description,
    notes,
    createdBy,
  })
}

async function addCustomerDebit({
  customerId,
  amount,
  entryDate,
  notes = '',
  createdBy = null,
  entryType = 'adjustment_debit',
  description = 'Manual debit entry',
}) {
  const safeAmount = toNumber(amount, 0)
  if (safeAmount <= 0) {
    throw new Error('Valid debit amount required')
  }

  return createLedgerEntry({
    customerId,
    entryDate: entryDate || todayDate(),
    entryType,
    debit: safeAmount,
    credit: 0,
    description,
    notes,
    createdBy,
  })
}

async function addCustomerCredit({
  customerId,
  amount,
  entryDate,
  notes = '',
  createdBy = null,
  entryType = 'adjustment_credit',
  description = 'Manual credit entry',
}) {
  const safeAmount = toNumber(amount, 0)
  if (safeAmount <= 0) {
    throw new Error('Valid credit amount required')
  }

  return createLedgerEntry({
    customerId,
    entryDate: entryDate || todayDate(),
    entryType,
    debit: 0,
    credit: safeAmount,
    description,
    notes,
    createdBy,
  })
}

async function attachItemsToEntries(entries) {
  if (!entries || !entries.length) return entries || []

  const billIds = []
  const purchaseIds = []

  for (const entry of entries) {
    const refId = Number(entry.reference_id)
    if (!refId) continue
    const refType = String(entry.reference_type || '').toLowerCase()
    const entryType = String(entry.entry_type || '').toLowerCase()

    if (refType === 'bill' || refType === 'invoice' || entryType.includes('sale')) {
      billIds.push(refId)
    } else if (refType === 'purchase_invoice' || entryType.includes('purchase')) {
      purchaseIds.push(refId)
    }
  }

  const itemsByBill = new Map()
  const invoiceNoByBill = new Map()
  if (billIds.length > 0) {
    const uniqueBillIds = [...new Set(billIds)]
    const placeholders = uniqueBillIds.map(() => '?').join(',')
    
    // Fetch bill invoice_no
    const billRows = await db.query(
      `SELECT id, invoice_no FROM bills WHERE id IN (${placeholders})`,
      uniqueBillIds
    )
    for (const b of billRows) {
      invoiceNoByBill.set(Number(b.id), b.invoice_no)
    }

    // Fetch bill items
    const rows = await db.query(
      `SELECT
         id,
         bill_id,
         COALESCE(NULLIF(TRIM(item_name), ''), NULLIF(TRIM(product_name), ''), 'Item ' || id) AS item_name,
         COALESCE(lot_no, '') AS lot_no,
         qty,
         weight,
         price,
         amount,
         total
       FROM sales_invoice_items
       WHERE bill_id IN (${placeholders})
       ORDER BY id ASC`,
      uniqueBillIds
    )
    for (const row of rows) {
      const bId = Number(row.bill_id)
      if (!itemsByBill.has(bId)) itemsByBill.set(bId, [])
      itemsByBill.get(bId).push({
        id: row.id,
        item_name: row.item_name,
        lot_no: row.lot_no || '',
        qty: toNumber(row.qty),
        weight: toNumber(row.weight),
        price: toNumber(row.price),
        amount: toNumber(row.amount || row.total),
      })
    }
  }

  const itemsByPurchase = new Map()
  const invoiceNoByPurchase = new Map()
  if (purchaseIds.length > 0) {
    const uniquePurchaseIds = [...new Set(purchaseIds)]
    const placeholders = uniquePurchaseIds.map(() => '?').join(',')

    // Fetch purchase invoice_no
    const purRows = await db.query(
      `SELECT id, COALESCE(purchase_no, invoice_no) AS invoice_no FROM purchase_invoices WHERE id IN (${placeholders})`,
      uniquePurchaseIds
    )
    for (const p of purRows) {
      invoiceNoByPurchase.set(Number(p.id), p.invoice_no)
    }

    // Fetch purchase items
    const rows = await db.query(
      `SELECT
         id,
         purchase_invoice_id,
         COALESCE(NULLIF(TRIM(item_name), ''), NULLIF(TRIM(product_name), ''), 'Item ' || id) AS item_name,
         COALESCE(lot_no, '') AS lot_no,
         qty,
         weight,
         weight_unit,
         price,
         amount,
         total
       FROM purchase_invoice_items
       WHERE purchase_invoice_id IN (${placeholders})
       ORDER BY id ASC`,
      uniquePurchaseIds
    )
    for (const row of rows) {
      const pId = Number(row.purchase_invoice_id)
      if (!itemsByPurchase.has(pId)) itemsByPurchase.set(pId, [])
      itemsByPurchase.get(pId).push({
        id: row.id,
        item_name: row.item_name,
        lot_no: row.lot_no || '',
        qty: toNumber(row.qty),
        weight: toNumber(row.weight),
        weight_unit: row.weight_unit || 'kg',
        price: toNumber(row.price),
        amount: toNumber(row.amount || row.total),
      })
    }
  }

  return entries.map((entry) => {
    const refId = Number(entry.reference_id)
    const refType = String(entry.reference_type || '').toLowerCase()
    const entryType = String(entry.entry_type || '').toLowerCase()

    let items = []
    let invoiceNo = null

    if (refId && (refType === 'bill' || refType === 'invoice' || entryType.includes('sale'))) {
      items = itemsByBill.get(refId) || []
      invoiceNo = invoiceNoByBill.get(refId) || null
    } else if (refId && (refType === 'purchase_invoice' || entryType.includes('purchase'))) {
      items = itemsByPurchase.get(refId) || []
      invoiceNo = invoiceNoByPurchase.get(refId) || null
    }

    return {
      ...entry,
      invoice_no: invoiceNo || entry.invoice_no || null,
      items,
    }
  })
}

async function adjustPartyBalance({
  type,
  partyId,
  mode = 'direct_balance',
  targetBalance = 0,
  side = 'debit',
  amount = 0,
  entryDate = null,
  notes = '',
  createdBy = null,
}) {
  const safePartyId = toNumber(partyId, 0)
  if (!safePartyId) throw new Error('Valid party ID is required')
  if (!['customer', 'supplier'].includes(type)) throw new Error('Type must be customer or supplier')

  const safeEntryDate = cleanText(entryDate, todayDate())
  const safeNotes = cleanText(notes, '')

  let account
  if (type === 'customer') {
    account = await ensureCustomerLedgerAccount(safePartyId)
  } else {
    account = await ensureSupplierLedgerAccount(safePartyId)
  }

  const totals = await getAccountTotals(account.id)
  const currentBalance = toNumber(totals.balance, 0)

  let adjSide = side
  let adjAmount = 0
  let desc = ''

  if (mode === 'direct_balance') {
    const safeTarget = toNumber(targetBalance, 0)
    const diff = safeTarget - currentBalance

    if (Math.abs(diff) < 0.0001) {
      return {
        success: true,
        message: 'Balance pehle se barabar hai. Koi adjustment darkar nahi.',
        previousBalance: currentBalance,
        newBalance: safeTarget,
        adjustedAmount: 0,
      }
    }

    if (type === 'customer') {
      if (diff > 0) {
        adjSide = 'debit'
        adjAmount = diff
        desc = `Balance edit: Rs ${currentBalance.toLocaleString()} se Rs ${safeTarget.toLocaleString()} (+Rs ${diff.toLocaleString()} Debit)`
      } else {
        adjSide = 'credit'
        adjAmount = Math.abs(diff)
        desc = `Balance edit: Rs ${currentBalance.toLocaleString()} se Rs ${safeTarget.toLocaleString()} (-Rs ${Math.abs(diff).toLocaleString()} Credit)`
      }
    } else {
      if (diff > 0) {
        adjSide = 'credit'
        adjAmount = diff
        desc = `Balance edit: Rs ${currentBalance.toLocaleString()} se Rs ${safeTarget.toLocaleString()} (+Rs ${diff.toLocaleString()} Credit)`
      } else {
        adjSide = 'debit'
        adjAmount = Math.abs(diff)
        desc = `Balance edit: Rs ${currentBalance.toLocaleString()} se Rs ${safeTarget.toLocaleString()} (-Rs ${Math.abs(diff).toLocaleString()} Debit)`
      }
    }
  } else {
    adjAmount = toNumber(amount, 0)
    if (adjAmount <= 0) throw new Error('Adjustment amount positive hona chahiye')
    adjSide = side === 'credit' ? 'credit' : 'debit'
    desc = cleanText(notes, `Manual ${type} ${adjSide} adjustment`)
  }

  const entryType = type === 'customer'
    ? (adjSide === 'debit' ? 'customer_debit' : 'customer_credit')
    : (adjSide === 'debit' ? 'supplier_debit' : 'supplier_credit')

  const sqlite = db.getConnection()
  insertLedgerEntry(sqlite, {
    accountId: account.id,
    entryDate: safeEntryDate,
    entryType,
    debit: adjSide === 'debit' ? adjAmount : 0,
    credit: adjSide === 'credit' ? adjAmount : 0,
    description: desc,
    notes: safeNotes,
    createdBy,
  })

  recalculateAccountBalances(sqlite, account.id, type === 'customer' ? 'debit-credit' : 'credit-debit')

  const newTotals = await getAccountTotals(account.id)
  return {
    success: true,
    message: `Balance kamyabi se Rs ${Number(newTotals.balance).toLocaleString()} update ho gaya.`,
    previousBalance: currentBalance,
    newBalance: toNumber(newTotals.balance),
    adjustedAmount: adjAmount,
    adjustedSide: adjSide,
  }
}

async function getCustomerLedger(customerId) {
  const customer = await getCustomerById(customerId)
  if (!customer) {
    throw new Error('Customer not found')
  }

  const account = await getLedgerAccountByCustomer(customerId)
  if (!account) {
    return {
      customer,
      account: null,
      summary: {
        total_debit: 0,
        total_credit: 0,
        balance: 0,
      },
      entries: [],
    }
  }

  const summary = await getAccountTotals(account.id)

  const entries = await db.query(
    `SELECT
      id,
      account_id,
      entry_date,
      entry_type,
      reference_type,
      reference_id,
      debit,
      credit,
      balance_after,
      description,
      notes,
      created_by,
      created_at,
      updated_at,
      (SELECT ct.payment_method FROM cash_transactions ct
       WHERE ct.reference_type = 'ledger_entry' AND ct.reference_id = ledger_entries.id
         AND ct.deleted_at IS NULL ORDER BY ct.id DESC LIMIT 1) AS payment_method,
      (SELECT ct.source_of_payment FROM cash_transactions ct
       WHERE ct.reference_type = 'ledger_entry' AND ct.reference_id = ledger_entries.id
         AND ct.deleted_at IS NULL ORDER BY ct.id DESC LIMIT 1) AS source_of_payment
     FROM ledger_entries
     WHERE account_id = ? AND deleted_at IS NULL
     ORDER BY entry_date DESC, id DESC
     LIMIT 2000`,
    [account.id]
  )

  const mappedEntries = entries.reverse().map((row) => {
    const debit = toNumber(row.debit)
    const credit = toNumber(row.credit)

    return {
      ...row,
      debit,
      credit,
      balance_after: toNumber(row.balance_after),
    }
  })

  const entriesWithItems = await attachItemsToEntries(mappedEntries)

  return {
    customer,
    account,
    summary: {
      total_debit: toNumber(summary.total_debit),
      total_credit: toNumber(summary.total_credit),
      balance: toNumber(summary.balance),
    },
    entries: entriesWithItems,
  }
}

async function getCustomersLedgerSummary() {
  const rows = await db.query(
    `SELECT
      c.id,
      COALESCE(c.name, 'Customer ' || c.id) AS customer_name,
      c.status,
      c.phone,
      c.city,
      la.id AS account_id,
      COALESCE(SUM(le.debit), 0) AS total_debit,
      COALESCE(SUM(le.credit), 0) AS total_credit,
      COALESCE(SUM(le.debit), 0) - COALESCE(SUM(le.credit), 0) AS balance
     FROM customers c
     LEFT JOIN ledger_accounts la
       ON la.owner_type = 'customer' AND la.owner_id = c.id
     LEFT JOIN ledger_entries le
       ON le.account_id = la.id AND le.deleted_at IS NULL
     WHERE c.deleted_at IS NULL OR c.deleted_at = ''
     GROUP BY c.id, c.status, la.id
     ORDER BY c.id DESC`
  )

  return rows.map((row) => ({
    ...row,
    total_debit: toNumber(row.total_debit),
    total_credit: toNumber(row.total_credit),
    balance: toNumber(row.balance),
  }))
}

async function getSupplierLedger(supplierId) {
  const supplier = await getSupplierById(supplierId)
  if (!supplier) {
    throw new Error('Supplier not found')
  }

  const account = await getLedgerAccountBySupplier(supplierId)
  if (!account) {
    return {
      supplier,
      account: null,
      summary: {
        total_debit: 0,
        total_credit: 0,
        balance: 0,
      },
      entries: [],
    }
  }

  const sqlite = db.getConnection()
  const syncPurchaseInvoices = sqlite.transaction(() => {
    const invoices = sqlite.prepare(`
      SELECT *
      FROM purchase_invoices
      WHERE (deleted_at IS NULL OR deleted_at = '')
        AND (
          supplier_id = ?
          OR (
            (supplier_id IS NULL OR supplier_id = 0)
            AND supplier_name = ?
          )
        )
      ORDER BY invoice_date ASC, id ASC
    `).all(supplierId, supplier.name || '')

    const existingEntry = sqlite.prepare(`
      SELECT id
      FROM ledger_entries
      WHERE reference_type = 'purchase_invoice'
        AND reference_id = ?
        AND entry_type = ?
        AND deleted_at IS NULL
      LIMIT 1
    `)

    const linkSupplier = sqlite.prepare(`
      UPDATE purchase_invoices
      SET supplier_id = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
        AND (supplier_id IS NULL OR supplier_id = 0)
    `)

    for (const invoice of invoices) {
      const invoiceDate = invoice.invoice_date || invoice.purchase_date || invoice.created_at || todayDate()
      const total = toNumber(invoice.total)
      const paidAmount = toNumber(invoice.paid_amount)
      const invoiceNo = invoice.purchase_no || invoice.invoice_no || invoice.id

      linkSupplier.run(supplierId, invoice.id)

      if (total > 0 && !existingEntry.get(invoice.id, 'purchase_credit')) {
        insertLedgerEntry(sqlite, {
          accountId: account.id,
          entryDate: invoiceDate,
          entryType: 'purchase_credit',
          credit: total,
          referenceType: 'purchase_invoice',
          referenceId: invoice.id,
          description: `Purchase invoice ${invoiceNo}`,
          notes: invoice.notes || '',
          createdBy: invoice.created_by || null,
        })
      }

      if (paidAmount > 0 && !existingEntry.get(invoice.id, 'supplier_payment')) {
        insertLedgerEntry(sqlite, {
          accountId: account.id,
          entryDate: invoiceDate,
          entryType: 'supplier_payment',
          debit: paidAmount,
          referenceType: 'purchase_invoice',
          referenceId: invoice.id,
          description: `Payment paid against purchase ${invoiceNo}`,
          notes: invoice.notes || '',
          createdBy: invoice.created_by || null,
        })
      }
    }

    recalculateAccountBalances(sqlite, account.id, 'credit-debit')
  })

  syncPurchaseInvoices()

  const summaryRows = await db.query(
    `SELECT
        COALESCE(SUM(debit), 0) AS total_debit,
        COALESCE(SUM(credit), 0) AS total_credit,
        COALESCE(SUM(credit), 0) - COALESCE(SUM(debit), 0) AS balance
     FROM ledger_entries
     WHERE account_id = ? AND deleted_at IS NULL`,
    [account.id]
  )
  const summary = summaryRows[0] || {}

  const entries = await db.query(
    `SELECT
      id,
      account_id,
      entry_date,
      entry_type,
      reference_type,
      reference_id,
      debit,
      credit,
      balance_after,
      description,
      notes,
      created_by,
      created_at,
      updated_at,
      (SELECT ct.payment_method FROM cash_transactions ct
       WHERE ct.reference_type = 'ledger_entry' AND ct.reference_id = ledger_entries.id
         AND ct.deleted_at IS NULL ORDER BY ct.id DESC LIMIT 1) AS payment_method,
      (SELECT ct.source_of_payment FROM cash_transactions ct
       WHERE ct.reference_type = 'ledger_entry' AND ct.reference_id = ledger_entries.id
         AND ct.deleted_at IS NULL ORDER BY ct.id DESC LIMIT 1) AS source_of_payment
     FROM ledger_entries
     WHERE account_id = ? AND deleted_at IS NULL
     ORDER BY entry_date DESC, id DESC
     LIMIT 2000`,
    [account.id]
  )

  const mappedEntries = entries.reverse().map((row) => {
    const debit = toNumber(row.debit)
    const credit = toNumber(row.credit)

    return {
      ...row,
      debit,
      credit,
      balance_after: toNumber(row.balance_after),
    }
  })

  const entriesWithItems = await attachItemsToEntries(mappedEntries)

  return {
    supplier,
    account,
    summary: {
      total_debit: toNumber(summary.total_debit),
      total_credit: toNumber(summary.total_credit),
      balance: toNumber(summary.balance),
    },
    entries: entriesWithItems,
  }
}

async function getSuppliersLedgerSummary() {
  const rows = await db.query(
    `SELECT
      s.id,
      COALESCE(s.name, 'Supplier ' || s.id) AS supplier_name,
      s.status,
      s.company_name,
      s.phone,
      s.city,
      la.id AS account_id,
      COALESCE(SUM(le.debit), 0) AS total_debit,
      COALESCE(SUM(le.credit), 0) AS total_credit,
      COALESCE(SUM(le.credit), 0) - COALESCE(SUM(le.debit), 0) AS balance
     FROM suppliers s
     LEFT JOIN ledger_accounts la
       ON la.owner_type = 'supplier' AND la.owner_id = s.id
     LEFT JOIN ledger_entries le
       ON le.account_id = la.id AND le.deleted_at IS NULL
     WHERE s.deleted_at IS NULL OR s.deleted_at = ''
     GROUP BY s.id, s.status, la.id
     ORDER BY s.id DESC`
  )

  return rows.map((row) => ({
    ...row,
    total_debit: toNumber(row.total_debit),
    total_credit: toNumber(row.total_credit),
    balance: toNumber(row.balance),
  }))
}

export {
  ensureCustomerLedgerAccount,
  ensureSupplierLedgerAccount,
  getLedgerAccountByCustomer,
  getLedgerAccountBySupplier,
  createLedgerEntry,
  createSupplierLedgerEntry,
  receiveCustomerPayment,
  paySupplier,
  addCustomerDebit,
  addCustomerCredit,
  addSupplierDebit,
  addSupplierCredit,
  getCustomerLedger,
  getCustomersLedgerSummary,
  getSupplierLedger,
  getSuppliersLedgerSummary,
  recalculateAccountBalances,
  adjustPartyBalance,
  attachItemsToEntries,
}
