// Parse a small SQL grammar. Only compiled templates reach SQLite.
function compileQuery(input) {
  if (typeof input !== 'string' || input.length > 500 || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(input)) throw Error('Use one line of SQL.')
  const query = input.trim().replace(/;$/, '').trim()
  let match = /^SELECT \* FROM (customers|suppliers) WHERE id = ([1-9]\d{0,14})$/i.exec(query)
  if (match) return { read: true, sql: "SELECT id,name,email,phone,address,status FROM " + match[1] + " WHERE id=? AND COALESCE(deleted_at,'')=''", args: [Number(match[2])] }
  match = /^UPDATE (customers|suppliers) SET (name|phone|email|address|custom_[a-z0-9_]{1,32}) = '((?:[^']|'')*)' WHERE id = ([1-9]\d{0,14})$/i.exec(query)
  if (match) {
    const value = match[3].replaceAll("''", "'")
    if (match[2].toLowerCase() === 'name' && !value.trim()) throw Error('Name required.')
    return { sql: "UPDATE " + match[1] + " SET " + match[2] + "=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND COALESCE(deleted_at,'')=''", args: [value, Number(match[4])] }
  }
  match = /^INSERT INTO (customers|suppliers) \(name\) VALUES \('((?:[^']|'')+)'\)$/i.exec(query)
  if (match && match[2].trim()) return { sql: 'INSERT INTO ' + match[1] + ' (name) VALUES (?)', args: [match[2].replaceAll("''", "'")] }
  match = /^DELETE FROM (customers|suppliers) WHERE id = ([1-9]\d{0,14})$/i.exec(query)
  if (match) return { sql: "UPDATE " + match[1] + " SET deleted_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND COALESCE(deleted_at,'')=''", args: [Number(match[2])] }
  match = /^ALTER TABLE (customers|suppliers) ADD COLUMN (custom_[a-z0-9_]{1,32}) TEXT$/i.exec(query)
  if (match) return { schema: true, sql: 'ALTER TABLE ' + match[1] + ' ADD COLUMN ' + match[2] + ' TEXT', args: [] }
  throw Error('Unsupported query. Use the exact format shown in the examples.')
}

function executeRequest(db, machine, job) {
  if (!machine || machine !== job.machine || !job.id) throw Error('Wrong client.')
  const op = compileQuery(job.query)
  return db.transaction(() => {
    db.exec('CREATE TABLE IF NOT EXISTS support_receipts (id TEXT PRIMARY KEY, processed_at TEXT DEFAULT CURRENT_TIMESTAMP)')
    db.prepare('INSERT INTO support_receipts (id) VALUES (?)').run(job.id)
    const statement = db.prepare(op.sql)
    if (op.read) return statement.get(...op.args) || 'No matching record'
    const result = statement.run(...op.args)
    if (!op.schema && result.changes !== 1) throw Error('No matching record')
    return op.schema ? 'Column added' : 'One record changed'
  }).immediate()
}
module.exports = { compileQuery, executeRequest }
