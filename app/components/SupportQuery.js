'use client'

import { useEffect, useState } from 'react'

const button = 'rounded-lg bg-indigo-700 text-white px-3 py-2 text-xs font-semibold disabled:opacity-50'
const field = 'block w-full rounded-lg border border-gray-300 p-2 text-sm'
const examples = [
  'SELECT * FROM customers WHERE id = 1',
  "UPDATE suppliers SET phone = '03000000000' WHERE id = 1",
  "INSERT INTO customers (name) VALUES ('Example')",
  'DELETE FROM suppliers WHERE id = 1',
  'ALTER TABLE customers ADD COLUMN custom_reference TEXT',
]

function Panel({ title, close, children }) {
  return <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4">
    <section role="dialog" aria-modal="true" aria-label={title} className="max-h-[90vh] overflow-auto w-full max-w-xl rounded-xl bg-white p-5 text-left text-sm text-gray-900 space-y-3 whitespace-normal">
      <div className="flex justify-between"><strong>{title}</strong><button type="button" onClick={close}>Close</button></div>
      {children}
    </section>
  </div>
}

export function SupportReview({ email }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  async function review(event) {
    event.preventDefault()
    const form = event.currentTarget
    const fields = new FormData(form)
    form.reset()
    setBusy(true)
    setMessage('')
    try {
      setMessage(await window.electronAPI.reviewSupport({ email, password: fields.get('password'), code: fields.get('code').trim() }))
    } catch (error) { setMessage(error.message) }
    finally { setBusy(false) }
  }
  return <>
    <button type="button" className={button} onClick={() => setOpen(true)}>Support</button>
    {open && <Panel title="Review support request" close={() => !busy && setOpen(false)}>
      <form className="space-y-3" onSubmit={review}>
        <input name="code" aria-label="Support code" required placeholder="One-time support code" className={field}/>
        <input name="password" type="password" required aria-label="Local admin password" placeholder="Local admin password" className={field}/>
        <button className={button} disabled={busy}>Review on this server</button>
      </form>
      <p role="status" className="break-all">{message}</p>
    </Panel>}
  </>
}

export function SupportQuery({ client, close }) {
  const [query, setQuery] = useState('')
  const [jobs, setJobs] = useState([])
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const name = client.company_name || client.customer_name || client.hostname
  async function call(action, fields = {}) {
    const res = await fetch('/api/support', {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': sessionStorage.getItem('admin_auth_password') || '' },
      body: JSON.stringify({ action, licenseId: client.id, machine: client.machine_id, ...fields }),
    })
    const data = await res.json()
    if (!res.ok) throw Error(data.error || 'Request failed')
    return data
  }
  async function refresh() {
    try { setJobs((await call('history')).jobs) }
    catch (err) { setError(err.message) }
  }
  useEffect(() => {
    refresh()
    const timer = setInterval(refresh, 15000)
    return () => clearInterval(timer)
  }, [])
  async function submit(id) {
    if (!window.confirm([id ? 'Cancel pending request?' : 'Queue for local approval?', name, client.machine_id, id || query].join('\n'))) return
    setBusy(true)
    setError('')
    try {
      if (id) await call('cancel', { id })
      else {
        setCode((await call('queue', { query })).code)
        setQuery('')
      }
      await refresh()
    } catch (err) { setError(err.message) }
    finally { setBusy(false) }
  }
  return <Panel title="Database query" close={() => !busy && close()}>
    <p className="bg-indigo-50 p-3 rounded-lg break-all">{name} · {client.hostname}<br/>{client.machine_id}</p>
    <p>One shared client database. Queries and results are logged. DELETE archives a record. SELECT returns contact details only.</p>
    <select className={field} value="" aria-label="Query examples" onChange={e => setQuery(e.target.value)}>
      <option value="">Choose a template</option>
      {examples.map(example => <option key={example}>{example}</option>)}
    </select>
    <textarea aria-label="SQL query" className={field + ' font-mono'} maxLength={500} rows={3} value={query} onChange={e => setQuery(e.target.value)}/>
    <p className="text-xs">Use customers or suppliers. Update one name, phone, email, address or custom_ field by ID.</p>
    <button type="button" className={button} disabled={busy || !query.trim()} onClick={() => submit()}>Queue for approval</button>
    {code && <div className="rounded bg-green-50 p-3">Share privately with this server admin. Open Support within 24 hours. Copy before closing.<code className="block break-all select-all">{code}</code></div>}
    {error && <p role="alert" className="text-red-700">{error}</p>}
    <h3 className="font-bold">Recent requests</h3>
    {jobs.map(job => <div key={job.id} className="border-t pt-2 text-xs break-all">
      <strong>{job.status}</strong> · {new Date(job.created_at).toLocaleString()}
      <code className="block">{job.statement}</code>
      {job.result && <p>{job.result}</p>}
      {job.status === 'pending' && <button type="button" disabled={busy} className="text-red-700" onClick={() => submit(job.id)}>Cancel request</button>}
    </div>)}
  </Panel>
}
