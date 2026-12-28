const test = require('node:test')
const assert = require('node:assert/strict')
const Database = require('better-sqlite3')
const { compileQuery, executeRequest } = require('../electron/support-query')

test('support operations are targeted, one-time and scoped', () => {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE customers(id INTEGER PRIMARY KEY,name TEXT,email TEXT,phone TEXT,address TEXT,status TEXT,deleted_at TEXT,updated_at TEXT)')
  const run = (id, query, machine = 'A') => executeRequest(db, machine, { machine: 'A', id, query })
  const insert = "INSERT INTO customers (name) VALUES ('Test')"
  assert.throws(() => run('1', insert, 'B'), /Wrong client/)
  run('1', insert)
  assert.throws(() => run('1', insert), /UNIQUE/)
  run('2', "UPDATE customers SET name = 'O''Brien' WHERE id = 1")
  assert.equal(run('3', 'SELECT * FROM customers WHERE id = 1').name, "O'Brien")
  run('4', 'ALTER TABLE customers ADD COLUMN custom_note TEXT')
  run('5', 'DELETE FROM customers WHERE id = 1')
  assert.ok(db.prepare('SELECT deleted_at FROM customers').get().deleted_at)
  assert.throws(() => run('6', 'DELETE FROM customers WHERE id = 1'), /No matching/)
  assert.equal(db.prepare('SELECT count(*) n FROM support_receipts').get().n, 5)
  db.close()
})

test('unsafe operations rejected', () => {
  for (const sql of ['DELETE FROM customers', 'SELECT * FROM users WHERE id = 1',
    'DELETE FROM suppliers WHERE id = 1; DROP TABLE users', 'ATTACH DATABASE x AS y',
    "UPDATE customers SET name = 'X' WHERE id = 1 OR 1=1"]) {
    assert.throws(() => compileQuery(sql))
  }
})
