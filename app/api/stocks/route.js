import db from '@/lib/db'
import { saveImageFile } from '@/lib/saveImage'
import { NextResponse } from 'next/server'
import { localDateString } from '@/lib/date.js'

function toNumber(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function clean(value, fallback = '') {
  const text = String(value ?? '').trim()
  return text || fallback
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url)
    const paginate = searchParams.get('paginate') === '1'
    const page = Math.max(1, toNumber(searchParams.get('page'), 1))
    const limit = Math.max(1, Math.min(toNumber(searchParams.get('limit'), 50), 200))
    const search = clean(searchParams.get('search'))
    const category = clean(searchParams.get('category'))
    const supplier = clean(searchParams.get('supplier'))
    const store = clean(searchParams.get('store'))
    const lot = clean(searchParams.get('lot'))
    const lowStock = searchParams.get('lowStock') === '1'
    const expiringSoon = searchParams.get('expiringSoon') === '1'
    const conditions = ["(s.deleted_at IS NULL OR s.deleted_at = '')"]
    const params = []
    if (search) {
      conditions.push('(s.item_code LIKE ? OR s.item_name LIKE ? OR s.lot_no LIKE ?)')
      params.push(`%${search}%`, `%${search}%`, `%${search}%`)
    }
    if (category) { conditions.push('s.category = ?'); params.push(category) }
    if (supplier) { conditions.push('s.supplier_name = ?'); params.push(supplier) }
    if (store) { conditions.push('CAST(s.store_id AS TEXT) = ?'); params.push(store) }
    if (lot) { conditions.push('(s.lot_no = ? OR s.lot_no LIKE ?)'); params.push(lot, `%${lot}%`) }
    if (lowStock) conditions.push('COALESCE(NULLIF(s.qty, 0), s.quantity, 0) <= 5')
    if (expiringSoon) conditions.push("date(s.expire_date) BETWEEN date('now') AND date('now', '+7 days')")
    const whereSql = `WHERE ${conditions.join(' AND ')}`
    const pagingSql = paginate ? `LIMIT ${limit} OFFSET ${(page - 1) * limit}` : ''

    const rows = await db.query(`
      WITH purchase_cost_by_stock AS (
        SELECT
          stock_id,
          SUM(qty * price) / NULLIF(SUM(qty), 0)
            AS avg_purchase_price
        FROM purchase_invoice_items
        WHERE stock_id IS NOT NULL
        GROUP BY stock_id
      ),
      purchase_cost_by_name AS (
        SELECT
          LOWER(TRIM(COALESCE(item_name, product_name, ''))) AS item_key,
          SUM(qty * price) / NULLIF(SUM(qty), 0)
            AS avg_purchase_price
        FROM purchase_invoice_items
        GROUP BY LOWER(TRIM(COALESCE(item_name, product_name, '')))
      )
      SELECT
        s.*,
        COALESCE(purchased.total_purchased_qty, 0) AS total_purchased_qty,
        COALESCE(sold.total_sold_qty, 0) AS total_sold_qty,
        COALESCE(sales.sales_amount, 0) AS sales_amount,
        COALESCE(sales.cost_amount, 0) AS cost_amount,
        COALESCE(sales.sales_amount, 0) - COALESCE(sales.cost_amount, 0) AS profit_loss
      FROM stocks s
      LEFT JOIN (
        SELECT stock_id, SUM(qty) AS total_purchased_qty
        FROM stock_movements
        WHERE movement_type IN ('purchase_in', 'opening_stock', 'adjustment_in')
        GROUP BY stock_id
      ) purchased ON purchased.stock_id = s.id
      LEFT JOIN (
        SELECT stock_id, SUM(qty) AS total_sold_qty
        FROM stock_movements
        WHERE movement_type IN ('sale_out', 'purchase_return_out', 'adjustment_out', 'damage_out')
        GROUP BY stock_id
      ) sold ON sold.stock_id = s.id
      LEFT JOIN (
        SELECT
          sii.stock_id,
          SUM(COALESCE(NULLIF(sii.amount, 0), sii.qty * CASE WHEN COALESCE(sii.weight, 0) > 0 THEN sii.weight ELSE 1 END * sii.price)) AS sales_amount,
          SUM((CASE WHEN sii.price > 0 THEN COALESCE(NULLIF(sii.amount, 0), sii.qty * CASE WHEN COALESCE(sii.weight, 0) > 0 THEN sii.weight ELSE 1 END * sii.price) / sii.price ELSE sii.qty * CASE WHEN COALESCE(sii.weight, 0) > 0 THEN sii.weight ELSE 1 END END) * COALESCE(
            NULLIF(pc_stock.avg_purchase_price, 0),
            NULLIF(pc_name.avg_purchase_price, 0),
            NULLIF(st.purchase_rate, 0),
            NULLIF(st.purchase_price, 0),
            0
          )) AS cost_amount
        FROM sales_invoice_items sii
        LEFT JOIN stocks st ON st.id = sii.stock_id
        LEFT JOIN purchase_cost_by_stock pc_stock ON pc_stock.stock_id = sii.stock_id
        LEFT JOIN purchase_cost_by_name pc_name
          ON pc_name.item_key = LOWER(TRIM(COALESCE(sii.item_name, sii.product_name, st.item_name, '')))
        LEFT JOIN bills b ON b.id = sii.bill_id
        WHERE b.id IS NULL OR b.deleted_at IS NULL OR b.deleted_at = ''
        GROUP BY sii.stock_id
      ) sales ON sales.stock_id = s.id
      ${whereSql}
      ORDER BY date(s.purchase_date) DESC, s.id DESC
      ${pagingSql}
    `, params)

    const summaryRows = await db.query(`
      SELECT
        COALESCE(NULLIF(TRIM(s.category), ''), 'Uncategorized') AS category,
        SUM(COALESCE(NULLIF(s.qty, 0), s.quantity, 0)) AS quantity,
        SUM(
          COALESCE(NULLIF(s.qty, 0), s.quantity, 0) *
          COALESCE(NULLIF(s.purchase_price, 0), NULLIF(s.purchase_rate, 0), 0)
        ) AS value
      FROM stocks s
      ${whereSql}
      GROUP BY COALESCE(NULLIF(TRIM(s.category), ''), 'Uncategorized')
      ORDER BY value DESC, category ASC
    `, params)

    const data = rows.map((row) => {
      const qty =
        Number(row.qty || 0) > 0
          ? Number(row.qty || 0)
          : Number(row.quantity || 0)

      return {
        ...row,
        lot_no: row.lot_no || '',
        qty,
        quantity: qty,
        available_stock: qty,
        current_stock_balance: qty,
        total_purchased_qty: Number(row.total_purchased_qty || 0),
        total_sold_qty: Number(row.total_sold_qty || 0),
        sales_amount: Number(row.sales_amount || 0),
        cost_amount: Number(row.cost_amount || 0),
        profit_loss: Number(row.profit_loss || 0),
        purchase_price: Number(row.purchase_price || 0),
        purchase_rate: Number(row.purchase_rate || 0),
        selling_rate: Number(row.selling_rate || 0),
        sale_price: Number(row.sale_price || row.selling_price || 0),
        selling_price: Number(row.selling_price || row.sale_price || 0),
        weight: Number(row.weight || 0),
        weight_unit: row.weight_unit || 'kg',
        name: row.name || row.item_name || row.product_name,
      }
    })

    let pagination = null
    if (paginate) {
      const countRows = await db.query(`SELECT COUNT(*) AS total FROM stocks s ${whereSql}`, params)
      const total = Number(countRows[0]?.total || 0)
      pagination = { page, limit, total, totalPages: Math.ceil(total / limit) }
    }
    const categorySummary = summaryRows.map((row) => ({
      category: row.category,
      quantity: Number(row.quantity || 0),
      value: Number(row.value || 0),
    }))
    return NextResponse.json({
      success: true,
      data,
      pagination,
      summary: {
        categorySummary,
        totalQuantity: categorySummary.reduce((sum, row) => sum + row.quantity, 0),
        totalValue: categorySummary.reduce((sum, row) => sum + row.value, 0),
      },
    })
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error.message || 'Failed to load stocks' },
      { status: 500 }
    )
  }
}

export async function POST(req) {
  try {
    const formData = await req.formData()
    const image = formData.get('image')
    const image_path = image && image.name ? await saveImageFile(image) : null
    const itemName =
      clean(formData.get('item_name')) ||
      clean(formData.get('item_code')) ||
      `Product-${Date.now()}`
    const lotNo = clean(formData.get('lot_no') || formData.get('lot'))
    const quantity = toNumber(formData.get('quantity'), 0)
    const entryDate = clean(formData.get('purchase_date'), localDateString())
    const purchasePrice = toNumber(formData.get('purchase_price'), 0)
    const purchaseRate = toNumber(formData.get('purchase_rate'), 0)
    const sellingPrice = toNumber(formData.get('selling_price'), 0)
    const sellingRate = toNumber(formData.get('selling_rate'), 0)
    const weight = toNumber(formData.get('weight'), 0)
    const storeId = toNumber(formData.get('store_id'), 0) || null

    if (quantity < 0) {
      throw new Error('A valid quantity is required.')
    }
    if (!storeId) throw new Error('Please select a store.')

    const sqlite = db.getConnection()
    const selectedStore = storeId
      ? sqlite.prepare("SELECT id, name FROM stores WHERE id = ? AND (deleted_at IS NULL OR deleted_at = '')").get(storeId)
      : null
    if (storeId && !selectedStore) throw new Error('Please select a valid store.')
    const result = sqlite.transaction(() => {
      const insert = sqlite.prepare(`
        INSERT INTO stocks (
          item_code, lot_no, item_name, category, quantity, qty, purchase_rate, purchase_price,
          selling_rate, selling_price, sale_price, expire_date, supplier_name, store_id, store_name, purchase_date,
          status, image_path, weight, weight_unit, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `).run(
        clean(formData.get('item_code'), `STK-${Date.now()}`),
        lotNo,
        itemName,
        clean(formData.get('category')),
        quantity,
        quantity,
        purchaseRate,
        purchasePrice,
        sellingRate,
        sellingPrice,
        sellingPrice,
        clean(formData.get('expire_date')) || null,
        clean(formData.get('supplier_name')),
        selectedStore?.id || null,
        selectedStore?.name || '',
        entryDate,
        clean(formData.get('status'), 'Active'),
        image_path,
        weight,
        clean(formData.get('weight_unit'), 'kg')
      )

      const stockId = Number(insert.lastInsertRowid)

      if (quantity > 0) {
        sqlite.prepare(`
          INSERT INTO stock_movements (
            stock_id, store_id, store_name, lot_no, movement_type, movement_date, reference_type, reference_id, qty, notes, created_at
          )
          VALUES (?, ?, ?, ?, 'opening_stock', ?, 'stock', ?, ?, 'Manual stock entry', CURRENT_TIMESTAMP)
        `).run(stockId, selectedStore?.id || null, selectedStore?.name || '', lotNo, entryDate, stockId, quantity)
      }

      return stockId
    })()

    return NextResponse.json({ success: true, message: 'Stock item added', data: { id: result } })
  } catch (error) {
    console.error('Add stock error:', error)
    return NextResponse.json(
      {
        success: false,
        message: error.message || 'Failed to add stock item',
      },
      { status: 500 }
    )
  }
}

export async function PUT(req) {
  try {
    const formData = await req.formData()
    const image = formData.get('image')
    let image_path = formData.get('existing_image')

    if (image && image.name) {
      image_path = await saveImageFile(image)
    }

    const stock = {
      id: Number(formData.get('id')),
      item_code: clean(formData.get('item_code'), `STK-${Date.now()}`),
      lot_no: clean(formData.get('lot_no') || formData.get('lot')),
      item_name:
        clean(formData.get('item_name')) ||
        clean(formData.get('item_code')) ||
        `Product-${Date.now()}`,
      category: clean(formData.get('category')),
      quantity: toNumber(formData.get('quantity'), 0),
      weight: toNumber(formData.get('weight'), 0),
      weight_unit: clean(formData.get('weight_unit'), 'kg'),
      purchase_price: toNumber(formData.get('purchase_price'), 0),
      purchase_rate: toNumber(formData.get('purchase_rate'), 0),
      selling_rate: toNumber(formData.get('selling_rate'), 0),
      selling_price: toNumber(formData.get('selling_price'), 0),
      expire_date: clean(formData.get('expire_date')) || null,
      supplier_name: clean(formData.get('supplier_name')),
      store_id: toNumber(formData.get('store_id'), 0) || null,
      purchase_date: clean(formData.get('purchase_date'), localDateString()),
      status: clean(formData.get('status'), 'Active'),
      image_path,
    }

    if (!stock.id) throw new Error('Invalid stock id')
    if (!stock.store_id) throw new Error('Please select a store.')
    if (stock.quantity < 0) {
      throw new Error('A valid quantity is required.')
    }

    const sqlite = db.getConnection()
    const selectedStore = stock.store_id
      ? sqlite.prepare("SELECT id, name FROM stores WHERE id = ? AND (deleted_at IS NULL OR deleted_at = '')").get(stock.store_id)
      : null
    if (stock.store_id && !selectedStore) throw new Error('Please select a valid store.')
    sqlite.transaction(() => {
      const existing = sqlite.prepare('SELECT quantity FROM stocks WHERE id = ?').get(stock.id)
      if (!existing) throw new Error('Stock not found')

      const previousQty = Number(existing.quantity || 0)
      const diff = stock.quantity - previousQty

      sqlite.prepare(`
        UPDATE stocks
        SET item_code = ?, lot_no = ?, item_name = ?, category = ?, quantity = ?, qty = ?,
            purchase_rate = ?, purchase_price = ?, selling_rate = ?, selling_price = ?, sale_price = ?, expire_date = ?,
            supplier_name = ?, store_id = ?, store_name = ?, purchase_date = ?, status = ?, image_path = ?,
            weight = ?, weight_unit = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        stock.item_code,
        stock.lot_no,
        stock.item_name,
        stock.category,
        stock.quantity,
        stock.quantity,
        stock.purchase_rate,
        stock.purchase_price,
        stock.selling_rate,
        stock.selling_price,
        stock.selling_price,
        stock.expire_date,
        stock.supplier_name,
        selectedStore?.id || null,
        selectedStore?.name || '',
        stock.purchase_date,
        stock.status,
        stock.image_path,
        stock.weight,
        stock.weight_unit,
        stock.id
      )

      if (diff !== 0) {
        sqlite.prepare(`
          INSERT INTO stock_movements (
            stock_id, store_id, store_name, lot_no, movement_type, movement_date, reference_type, reference_id, qty, notes, created_at
          )
          VALUES (?, ?, ?, ?, ?, 'stock', ?, ?, 'Manual stock adjustment', CURRENT_TIMESTAMP)
        `).run(
          stock.id,
          selectedStore?.id || null,
          selectedStore?.name || '',
          stock.lot_no,
          diff > 0 ? 'adjustment_in' : 'adjustment_out',
          stock.purchase_date,
          stock.id,
          Math.abs(diff)
        )
      }
    })()

    return NextResponse.json({ success: true, message: 'Stock item updated' })
  } catch (error) {
    console.error('Update stock error:', error)
    return NextResponse.json(
      {
        success: false,
        message: error.message || 'Failed to update stock item',
      },
      { status: 500 }
    )
  }
}

export async function DELETE(req) {
  const { id } = await req.json()
  await db.query(
    'UPDATE stocks SET deleted_at = CURRENT_TIMESTAMP, status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    ['Inactive', id]
  )
  return NextResponse.json({ success: true, message: 'Stock item deleted' })
}
