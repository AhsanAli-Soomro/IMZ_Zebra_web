import db from './db.js'
import { ensureCustomerLedgerAccount, recalculateAccountBalances } from './ledger.js'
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

function columnExists(sqlite, tableName, columnName) {
  return sqlite
    .prepare(`PRAGMA table_info(${tableName})`)
    .all()
    .some((column) => column.name === columnName)
}

async function getCustomerById(customerId) {
  if (!customerId) return null

  const rows = await db.query(
    `SELECT *
     FROM customers
     WHERE id = ?
     LIMIT 1`,
    [customerId]
  )

  return rows[0] || null
}

async function getStockById(stockId) {
  const rows = await db.query(
    `SELECT *
     FROM stocks
     WHERE id = ?
     LIMIT 1`,
    [stockId]
  )

  return rows[0] || null
}

async function getCustomerLedgerAccount(customerId) {
  await ensureCustomerLedgerAccount(customerId)

  const rows = await db.query(
    `SELECT *
     FROM ledger_accounts
     WHERE owner_type = 'customer' AND owner_id = ?
     LIMIT 1`,
    [customerId]
  )

  return rows[0] || null
}

async function getAccountCurrentBalance(accountId) {
  const rows = await db.query(
    `SELECT
       COALESCE(SUM(debit), 0) AS total_debit,
       COALESCE(SUM(credit), 0) AS total_credit,
       COALESCE(SUM(debit), 0) - COALESCE(SUM(credit), 0) AS balance
     FROM ledger_entries
     WHERE account_id = ? AND deleted_at IS NULL`,
    [accountId]
  )

  return toNumber(rows[0]?.balance, 0)
}

async function generateNextInvoiceNo() {
  const rows = await db.query(
    `SELECT invoice_prefix
     FROM company_profile
     ORDER BY id ASC
     LIMIT 1`
  )

  const prefix = cleanText(rows[0]?.invoice_prefix, 'INV')

  const lastRows = await db.query(
    `SELECT invoice_no
     FROM bills
     WHERE invoice_no IS NOT NULL AND invoice_no != ''
     ORDER BY id DESC
     LIMIT 1`
  )

  const lastInvoiceNo = cleanText(lastRows[0]?.invoice_no)
  let nextNumber = 1

  if (lastInvoiceNo) {
    const match = lastInvoiceNo.match(/(\d+)$/)
    if (match) {
      nextNumber = Number(match[1]) + 1
    }
  }

  return `${prefix}-${String(nextNumber).padStart(5, '0')}`
}

function normalizeInvoiceItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('Invoice items are required')
  }

  return items.map((item, index) => {
    const stockId = toNumber(item.stockId || item.stock_id || 0, 0)
    const qty = toNumber(item.qty, 0)
    const weight = toNumber(item.weight, 0)
    const weightAdjustment = toNumber(item.weightAdjustment ?? item.weight_adjustment, 0)
    const totalWeight = Math.max(0, qty * (weight > 0 ? weight : 1) + weightAdjustment)
    const price = toNumber(item.price, 0)
    const discount = toNumber(item.discount, 0)
    const tax = toNumber(item.tax, 0)
    const unit = cleanText(item.unit, 'pcs')
    const productName = cleanText(item.productName || item.product_name, '')
    const sku = cleanText(item.sku, '')

    if (!stockId) {
      throw new Error(`Item #${index + 1}: stockId is required`)
    }

    if (qty <= 0) {
      throw new Error(`Item #${index + 1}: valid qty is required`)
    }

    if (price <= 0) {
      throw new Error(`Item #${index + 1}: selling price is required`)
    }

    const lineSubtotal = totalWeight * price
    const total = lineSubtotal - discount + tax

    return {
      stockId,
      qty,
      weight,
      weightAdjustment,
      totalWeight,
      amount: lineSubtotal,
      price,
      discount,
      tax,
      total,
      unit,
      productName,
      sku,
    }
  })
}

async function validateStocks(items) {
  const requestedByStock = items.reduce((totals, item) => {
    totals.set(item.stockId, (totals.get(item.stockId) || 0) + item.qty)
    return totals
  }, new Map())

  for (const item of items) {
    const stock = await getStockById(item.stockId)

    if (!stock) {
      throw new Error(`Stock not found for item stockId=${item.stockId}`)
    }

    const availableQty = Number(stock.quantity || 0)

    const requestedQty = requestedByStock.get(item.stockId) || item.qty

    if (availableQty < requestedQty) {
      const stockName = stock.item_name || `Stock ${stock.id}`
      throw new Error(
        `Insufficient stock for "${stockName}". Available: ${availableQty}, Required: ${requestedQty}`
      )
    }

    item.stockRow = stock
    item.availableQty = availableQty

    if (!item.productName) {
      item.productName = stock.item_name || `Stock ${stock.id}`
    }

    if (!item.sku) {
      item.sku = cleanText(stock.item_code, '')
    }

    if (!item.unit || item.unit === 'pcs') {
      item.unit = 'pcs'
    }

    if (!item.price || Number(item.price) <= 0) {
      throw new Error(`Selling price required for "${item.productName}"`)
    }
  }
}

async function createInvoice({
  customerId = null,
  invoiceDate = null,
  dueDate = null,
  items = [],
  discount = 0,
  tax = 0,
  shipping = 0,
  brokerName = '',
  brokerCommission = 0,
  paidAmount = 0,
  paymentType = 'cash',
  sourceOfPayment = 'Customer',
  notes = '',
  createdBy = null,
}) {
  const safeCustomerId = customerId ? toNumber(customerId, 0) : null
  const safeInvoiceDate = cleanText(invoiceDate, todayDate())
  const safeDueDate = cleanText(dueDate, '')
  const safeDiscount = toNumber(discount, 0)
  const safeTax = toNumber(tax, 0)
  const safeShipping = toNumber(shipping, 0)
  const safeBrokerName = cleanText(brokerName, '')
  const safeBrokerCommission = toNumber(brokerCommission, 0)
  const safePaidAmount = toNumber(paidAmount, 0)
const safePaymentType = cleanText(paymentType, 'cash').toLowerCase()
const safeSourceOfPayment = cleanText(sourceOfPayment, 'Customer')
const safeNotes = cleanText(notes, '')

  if (!['cash', 'credit', 'partial'].includes(safePaymentType)) {
    throw new Error('paymentType must be cash, credit, or partial')
  }

  if ((safePaymentType === 'credit' || safePaymentType === 'partial') && !safeCustomerId) {
    throw new Error('customerId is required for credit/partial invoice')
  }

  if (safeCustomerId) {
    const customer = await getCustomerById(safeCustomerId)
    if (!customer) {
      throw new Error('Customer not found')
    }
  }

  const normalizedItems = normalizeInvoiceItems(items)
  await validateStocks(normalizedItems)

  const subtotal = normalizedItems.reduce(
    (sum, item) => sum + toNumber(item.amount, toNumber(item.qty) * toNumber(item.price)),
    0
  )
  const itemsDiscount = normalizedItems.reduce((sum, item) => sum + toNumber(item.discount), 0)
  const itemsTax = normalizedItems.reduce((sum, item) => sum + toNumber(item.tax), 0)

  const grandDiscount = itemsDiscount + safeDiscount
  const grandTax = itemsTax + safeTax
  const total = subtotal - grandDiscount + grandTax + safeShipping

  if (total < 0) {
    throw new Error('Invoice total cannot be negative')
  }

  let finalPaidAmount = safePaidAmount
  let paymentStatus = 'unpaid'

  if (safePaymentType === 'cash') {
    finalPaidAmount = total
    paymentStatus = total > 0 ? 'paid' : 'unpaid'
  } else if (safePaymentType === 'credit') {
    finalPaidAmount = 0
    paymentStatus = 'unpaid'
  } else if (safePaymentType === 'partial') {
    if (finalPaidAmount <= 0) {
      throw new Error('paidAmount is required for partial payment')
    }

    if (finalPaidAmount > total) {
      throw new Error('paidAmount cannot be greater than invoice total')
    }

    paymentStatus = finalPaidAmount === total ? 'paid' : 'partial'
  }

  const remainingAmount = total - finalPaidAmount
  const invoiceNo = await generateNextInvoiceNo()

  if (safeCustomerId) {
    await getCustomerLedgerAccount(safeCustomerId)
  }

  const sqlite = db.getConnection()

  const tx = sqlite.transaction(() => {
    const billInsert = sqlite.prepare(`
      INSERT INTO bills (
        invoice_no,
        customer_id,
        invoice_date,
        due_date,
        subtotal,
        discount,
        tax,
        shipping,
        broker_name,
        broker_commission,
        total,
        paid_amount,
        remaining_amount,
        payment_type,
        payment_status,
        notes,
        created_by,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `)

    const billResult = billInsert.run(
      invoiceNo,
      safeCustomerId,
      safeInvoiceDate,
      safeDueDate || null,
      subtotal,
      grandDiscount,
      grandTax,
      safeShipping,
      safeBrokerName,
      safeBrokerCommission,
      total,
      finalPaidAmount,
      remainingAmount,
      safePaymentType,
      paymentStatus,
      safeNotes,
      createdBy
    )

    const invoiceId = Number(billResult.lastInsertRowid)

    const itemInsert = sqlite.prepare(`
      INSERT INTO sales_invoice_items (
        bill_id,
        stock_id,
        product_name,
        item_name,
        lot_no,
        sku,
        unit,
        qty,
        weight,
        weight_adjustment,
        total_weight,
        price,
        amount,
        discount,
        tax,
        total,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `)

    const stockUpdate = sqlite.prepare(`
      UPDATE stocks
      SET 
        quantity = quantity - ?,
        qty = qty - ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `)

    const stockMovementInsert = sqlite.prepare(`
      INSERT INTO stock_movements (
        stock_id,
        store_id,
        store_name,
        lot_no,
        movement_type,
        movement_date,
        reference_type,
        reference_id,
        qty,
        notes,
        created_by,
        created_at
      ) VALUES (?, ?, ?, ?, 'sale_out', ?, 'invoice', ?, ?, ?, ?, CURRENT_TIMESTAMP)
    `)

    for (const item of normalizedItems) {
      const sourceStock = sqlite.prepare('SELECT lot_no, store_id, store_name FROM stocks WHERE id = ?').get(item.stockId)
      const amount = toNumber(item.amount, toNumber(item.qty) * toNumber(item.price))
      const lineTotal = amount - toNumber(item.discount) + toNumber(item.tax)

      itemInsert.run(
        invoiceId,
        item.stockId,
        item.productName,
        item.itemName || item.productName,
        sourceStock?.lot_no || '',
        item.sku,
        item.unit,
        item.qty,
        item.weight || 0,
        item.weightAdjustment || 0,
        item.totalWeight || 0,
        item.price,
        amount,
        item.discount,
        item.tax,
        lineTotal
      )

      stockUpdate.run(item.qty, item.qty, item.stockId)

      stockMovementInsert.run(
        item.stockId,
        sourceStock?.store_id || null,
        sourceStock?.store_name || '',
        sourceStock?.lot_no || '',
        safeInvoiceDate,
        invoiceId,
        item.qty,
        `Invoice ${invoiceNo}`,
        createdBy
      )
    }

    if (finalPaidAmount > 0) {
      const cashInsert = sqlite.prepare(`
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
        ) VALUES (?, 'in', 'sale_invoice_payment', 'bill', ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `)

      cashInsert.run(
        safeInvoiceDate,
        invoiceId,
        finalPaidAmount,
        safePaymentType === 'partial' ? 'cash' : safePaymentType,
        safeSourceOfPayment,
        `Invoice payment received ${invoiceNo}`,
        safeNotes,
        createdBy
      )
    }

    if (safeCustomerId && total > 0) {
      const account = sqlite
        .prepare(
          `SELECT *
       FROM ledger_accounts
       WHERE owner_type = 'customer' AND owner_id = ?
       LIMIT 1`
        )
        .get(safeCustomerId)

      if (!account) {
        throw new Error('Customer ledger account not found')
      }

      const previousBalance = toNumber(
        sqlite
          .prepare(
            `SELECT COALESCE(SUM(debit), 0) - COALESCE(SUM(credit), 0) AS balance
         FROM ledger_entries
         WHERE account_id = ? AND deleted_at IS NULL`
          )
          .get(account.id)?.balance,
        0
      )

      const balanceAfter = previousBalance + total

      sqlite
        .prepare(
          `INSERT INTO ledger_entries (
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
      ) VALUES (?, ?, 'sale_credit', 'bill', ?, ?, 0, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
        )
        .run(
          account.id,
          safeInvoiceDate,
          invoiceId,
          total,
          balanceAfter,
          `Invoice ${invoiceNo}`,
          safeNotes,
          createdBy
        )
    }

    if (safeCustomerId && finalPaidAmount > 0) {
      const account = sqlite
        .prepare(
          `SELECT *
           FROM ledger_accounts
           WHERE owner_type = 'customer' AND owner_id = ?
           LIMIT 1`
        )
        .get(safeCustomerId)

      if (!account) {
        throw new Error('Customer ledger account not found')
      }

      const previousBalance = toNumber(
        sqlite
          .prepare(
            `SELECT COALESCE(SUM(debit), 0) - COALESCE(SUM(credit), 0) AS balance
             FROM ledger_entries
             WHERE account_id = ? AND deleted_at IS NULL`
          )
          .get(account.id)?.balance,
        0
      )

      const balanceAfter = previousBalance - finalPaidAmount

      sqlite
        .prepare(
          `INSERT INTO ledger_entries (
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
          ) VALUES (?, ?, 'payment_received', 'bill', ?, 0, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
        )
        .run(
          account.id,
          safeInvoiceDate,
          invoiceId,
          finalPaidAmount,
          balanceAfter,
          `Payment received against invoice ${invoiceNo}`,
          safeNotes,
          createdBy
        )
    }

    if (safeCustomerId) {
      const account = sqlite
        .prepare(
          `SELECT id
           FROM ledger_accounts
           WHERE owner_type = 'customer' AND owner_id = ?
           LIMIT 1`
        )
        .get(safeCustomerId)

      if (account) {
        recalculateAccountBalances(sqlite, account.id)
      }
    }

    return {
      id: invoiceId,
      invoice_no: invoiceNo,
      customer_id: safeCustomerId,
      invoice_date: safeInvoiceDate,
      due_date: safeDueDate || null,
      subtotal,
      discount: grandDiscount,
      tax: grandTax,
      shipping: safeShipping,
      total,
      paid_amount: finalPaidAmount,
      remaining_amount: remainingAmount,
      payment_type: safePaymentType,
      payment_status: paymentStatus,
      notes: safeNotes,
    }
  })

  return tx()
}
async function deleteInvoice(invoiceId) {
  const id = Number(invoiceId)

  if (!id) {
    throw new Error('Invalid invoice id')
  }

  const invoiceRows = await db.query(
    `SELECT id, invoice_no, customer_id
     FROM bills
     WHERE id = ?
       AND (deleted_at IS NULL OR deleted_at = '')
     LIMIT 1`,
    [id]
  )

  const invoice = Array.isArray(invoiceRows) ? invoiceRows[0] : null

  if (!invoice) {
    throw new Error('Invoice not found')
  }

  const sqlite = db.getConnection()

  const tx = sqlite.transaction(() => {
    sqlite.prepare(`
      UPDATE bills
      SET deleted_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(id)

    sqlite.prepare(`
      UPDATE ledger_entries
      SET deleted_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE reference_type = 'bill'
        AND reference_id = ?
        AND deleted_at IS NULL
    `).run(id)

    if (columnExists(sqlite, 'cash_transactions', 'deleted_at')) {
      sqlite.prepare(`
        UPDATE cash_transactions
        SET deleted_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        WHERE reference_type = 'bill'
          AND reference_id = ?
          AND deleted_at IS NULL
      `).run(id)
    }

    if (invoice.customer_id) {
      const account = sqlite
        .prepare(
          `SELECT id
           FROM ledger_accounts
           WHERE owner_type = 'customer' AND owner_id = ?
           LIMIT 1`
        )
        .get(invoice.customer_id)

      if (account) {
        recalculateAccountBalances(sqlite, account.id)
      }
    }
  })

  tx()

  return {
    id,
    invoice_no: invoice.invoice_no,
  }
}
async function receiveInvoicePayment({
  invoiceId,
  amount,
  paymentDate = null,
  paymentMethod = 'cash',
  sourceOfPayment = 'Customer',
  notes = '',
  createdBy = null,
}) {
  const safeInvoiceId = Number(invoiceId || 0)
  const safeAmount = Number(amount || 0)
  const safePaymentDate = paymentDate || todayDate()
  const safePaymentMethod = cleanText(paymentMethod, 'cash')
  const safeSourceOfPayment = cleanText(sourceOfPayment, 'Customer')
  const safeNotes = cleanText(notes, '')

  if (!safeInvoiceId) throw new Error('Invalid invoice id')
  if (safeAmount <= 0) throw new Error('Valid payment amount required')

  const invoice = await getInvoiceById(safeInvoiceId)
  if (!invoice) throw new Error('Invoice not found')

  if (Number(invoice.remaining_amount || 0) <= 0) {
    throw new Error('This invoice is already fully paid')
  }

  if (safeAmount > Number(invoice.remaining_amount || 0)) {
    throw new Error('Payment amount cannot be greater than remaining amount')
  }

  const sqlite = db.getConnection()

  const tx = sqlite.transaction(() => {
    const newPaidAmount = Number(invoice.paid_amount || 0) + safeAmount
    const newRemainingAmount = Number(invoice.total || 0) - newPaidAmount

    let newStatus = 'unpaid'
    if (newRemainingAmount <= 0) {
      newStatus = 'paid'
    } else if (newPaidAmount > 0) {
      newStatus = 'partial'
    }

    sqlite
      .prepare(
        `UPDATE bills
         SET paid_amount = ?,
             remaining_amount = ?,
             payment_status = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .run(newPaidAmount, newRemainingAmount, newStatus, safeInvoiceId)

    sqlite
      .prepare(
        `INSERT INTO cash_transactions (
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
        ) VALUES (?, 'in', 'sale_invoice_payment', 'bill', ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
)
      .run(
        safePaymentDate,
        safeInvoiceId,
        safeAmount,
        safePaymentMethod,
        safeSourceOfPayment,
        `Invoice payment received ${invoice.invoice_no}`,
        safeNotes,
        createdBy
      )

    if (invoice.customer_id) {
      const account = sqlite
        .prepare(
          `SELECT *
           FROM ledger_accounts
           WHERE owner_type = 'customer' AND owner_id = ?
           LIMIT 1`
        )
        .get(invoice.customer_id)

      if (account) {
        const previousBalance = toNumber(
          sqlite
            .prepare(
              `SELECT COALESCE(SUM(debit), 0) - COALESCE(SUM(credit), 0) AS balance
               FROM ledger_entries
               WHERE account_id = ? AND deleted_at IS NULL`
            )
            .get(account.id)?.balance,
          0
        )

        const balanceAfter = previousBalance - safeAmount

        sqlite
          .prepare(
            `INSERT INTO ledger_entries (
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
            ) VALUES (?, ?, 'payment_received', 'bill', ?, 0, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
          )
          .run(
            account.id,
            safePaymentDate,
            safeInvoiceId,
            safeAmount,
            balanceAfter,
            `Payment received against invoice ${invoice.invoice_no}`,
            safeNotes,
            createdBy
          )

        recalculateAccountBalances(sqlite, account.id)
      }
    }

    return {
      invoice_id: safeInvoiceId,
      invoice_no: invoice.invoice_no,
      payment_received: safeAmount,
      paid_amount: newPaidAmount,
      remaining_amount: newRemainingAmount,
      payment_status: newStatus,
    }
  })

  return tx()
}

async function getInvoiceById(invoiceId) {
  const billRows = await db.query(
    `SELECT
       b.*,
       COALESCE(c.name, 'Walk-in Customer') AS customer_name,
       c.phone AS customer_phone
     FROM bills b
     LEFT JOIN customers c ON c.id = b.customer_id
     WHERE b.id = ? AND (b.deleted_at IS NULL OR b.deleted_at = '')
     LIMIT 1`,
    [invoiceId]
  )

  const invoice = billRows[0] || null
  if (!invoice) return null

  const items = await db.query(
    `WITH purchase_cost_by_stock AS (
      SELECT
        stock_id,
        SUM(qty * price) / NULLIF(SUM(qty), 0) AS avg_purchase_price
      FROM purchase_invoice_items
      WHERE stock_id IS NOT NULL
      GROUP BY stock_id
    ),
    purchase_cost_by_name AS (
      SELECT
        LOWER(TRIM(COALESCE(item_name, product_name, ''))) AS item_key,
        SUM(qty * price) / NULLIF(SUM(qty), 0) AS avg_purchase_price
      FROM purchase_invoice_items
      WHERE TRIM(COALESCE(item_name, product_name, '')) <> ''
      GROUP BY LOWER(TRIM(COALESCE(item_name, product_name, '')))
    )
    SELECT
      sii.*,
      COALESCE(
        sii.item_name,
        sii.product_name,
        s.item_name,
        'Stock ' || sii.stock_id
      ) AS item_name,
      COALESCE(
        sii.product_name,
        sii.item_name,
        s.item_name,
        'Stock ' || sii.stock_id
      ) AS product_name,
      COALESCE(
        NULLIF(pc_stock.avg_purchase_price, 0),
        NULLIF(pc_name.avg_purchase_price, 0),
        NULLIF(s.purchase_rate, 0),
        NULLIF(s.purchase_price, 0),
        0
      ) AS purchase_unit_cost
    FROM sales_invoice_items sii
    LEFT JOIN stocks s ON s.id = sii.stock_id
    LEFT JOIN purchase_cost_by_stock pc_stock ON pc_stock.stock_id = sii.stock_id
    LEFT JOIN purchase_cost_by_name pc_name
      ON pc_name.item_key = LOWER(TRIM(COALESCE(sii.item_name, sii.product_name, s.item_name, '')))
    WHERE sii.bill_id = ?
    ORDER BY sii.id ASC`,
    [invoiceId]
  )

  const normalizedItems = items.map((item) => {
    const qty = toNumber(item.qty)
    const weight = toNumber(item.weight)
    const price = toNumber(item.price)
    const amount = toNumber(item.amount) || qty * (weight > 0 ? weight : 1) * price
    const purchaseUnitCost = toNumber(item.purchase_unit_cost)
    const soldUnits = price > 0 ? amount / price : qty * (weight > 0 ? weight : 1)
    const costAmount = soldUnits * purchaseUnitCost

    return {
      ...item,
      qty,
      weight,
      price,
      amount,
      discount: toNumber(item.discount),
      tax: toNumber(item.tax),
      total: toNumber(item.total),
      purchase_unit_cost: purchaseUnitCost,
      cost_amount: costAmount,
      profit_amount: amount - costAmount,
    }
  })

  const invoiceProfit = normalizedItems.reduce(
    (sum, item) => sum + toNumber(item.profit_amount),
    0
  )

  return {
    ...invoice,
    subtotal: toNumber(invoice.subtotal),
    discount: toNumber(invoice.discount),
    tax: toNumber(invoice.tax),
    shipping: toNumber(invoice.shipping),
    total: toNumber(invoice.total),
    paid_amount: toNumber(invoice.paid_amount),
    remaining_amount: toNumber(invoice.remaining_amount),
    invoice_profit: invoiceProfit,
    items: normalizedItems,
  }
}

async function listInvoices({
  search = '',
  customerId = null,
  paymentStatus = '',
  paymentType = '',
  dateFrom = '',
  dateTo = '',
  limit = 50,
}) {
  const conditions = [`(b.deleted_at IS NULL OR b.deleted_at = '')`]
  const params = []

  if (search) {
    conditions.push(`(
      b.invoice_no LIKE ?
      OR COALESCE(c.name, '') LIKE ?
    )`)
    params.push(`%${search}%`, `%${search}%`)
  }

  if (customerId) {
    conditions.push(`b.customer_id = ?`)
    params.push(customerId)
  }

  if (paymentStatus) {
    conditions.push(`b.payment_status = ?`)
    params.push(paymentStatus)
  }

  if (paymentType) {
    conditions.push(`b.payment_type = ?`)
    params.push(paymentType)
  }

  if (dateFrom) {
    conditions.push(`date(b.invoice_date) >= date(?)`)
    params.push(dateFrom)
  }

  if (dateTo) {
    conditions.push(`date(b.invoice_date) <= date(?)`)
    params.push(dateTo)
  }

  const safeLimit = Math.max(1, Math.min(toNumber(limit, 50), 500))

  const rows = await db.query(
    `SELECT
       b.id,
       b.invoice_no,
       b.invoice_date,
       b.customer_id,
       COALESCE(c.name, 'Walk-in Customer') AS customer_name,
       b.broker_name,
       b.broker_commission,
       b.total,
       b.paid_amount,
       b.remaining_amount,
       b.payment_type,
       b.payment_status,
       b.created_at
     FROM bills b
     LEFT JOIN customers c ON c.id = b.customer_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY b.id DESC
     LIMIT ${safeLimit}`,
    params
  )

  return rows.map((row) => ({
    ...row,
    total: toNumber(row.total),
    paid_amount: toNumber(row.paid_amount),
    remaining_amount: toNumber(row.remaining_amount),
  }))
}

export {
  createInvoice,
  getInvoiceById,
  listInvoices,
  receiveInvoicePayment,
  deleteInvoice,
}
