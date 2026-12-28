'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { getStoredUser } from '@/lib/storage'

export default function Sidebar({ active, setActive, isOpen, onNavigate }) {
  const router = useRouter()
  const [userType, setUserType] = useState(null)
  const [allowedTabs, setAllowedTabs] = useState(['ALL'])
  const [userAllowedTabs, setUserAllowedTabs] = useState(['ALL'])

  useEffect(() => {
    const user = getStoredUser()
    setUserType(user?.user_type || null)

    if (user?.allowed_tabs) {
      try {
        if (user.allowed_tabs === 'ALL') {
          setUserAllowedTabs(['ALL'])
        } else if (Array.isArray(user.allowed_tabs)) {
          setUserAllowedTabs(user.allowed_tabs)
        } else {
          setUserAllowedTabs(JSON.parse(user.allowed_tabs))
        }
      } catch {
        setUserAllowedTabs(['ALL'])
      }
    }

    // Load cached tabs
    if (typeof window !== 'undefined') {
      try {
        const cached = window.localStorage.getItem('zebra_allowed_tabs')
        if (cached) {
          const parsed = JSON.parse(cached)
          if (Array.isArray(parsed) && parsed.length > 0) {
            setAllowedTabs(parsed)
          }
        }
      } catch {}
    }

    // Background sync with Neon cloud / License Server API
    let isSyncing = false

    async function syncLicense(options = {}) {
      if (isSyncing) return
      isSyncing = true

      try {
        let machineInfo = {}
        if (typeof window !== 'undefined' && window.electronAPI?.getMachineInfo) {
          machineInfo = await window.electronAPI.getMachineInfo()
        }

        const payload = {
          machine_id: machineInfo?.machineId,
          mac_address: machineInfo?.macAddress,
          hostname: machineInfo?.hostname,
          os_info: machineInfo?.osInfo,
          activation_key: machineInfo?.activationKey,
          ping_only: Boolean(options.ping_only),
          ...machineInfo,
        }
        if (window.electronAPI?.getAppVersion) payload.app_version = await window.electronAPI.getAppVersion()

        const res = await fetch('/api/license/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const data = await res.json()
        if (data && data.ok) {
          window.localStorage.setItem('zebra_last_sync_time', String(Date.now()))

          if (data.allow_updates !== undefined) {
            window.localStorage.setItem('zebra_allow_updates', String(data.allow_updates))
          }
          if (data.allowed_tabs) {
            setAllowedTabs(data.allowed_tabs)
            window.localStorage.setItem('zebra_allowed_tabs', JSON.stringify(data.allowed_tabs))
          }
          if (data.max_users) {
            window.localStorage.setItem('zebra_max_users', String(data.max_users))
          }
          if (data.broadcast_message) {
            window.localStorage.setItem('zebra_broadcast_msg', data.broadcast_message)
          } else {
            window.localStorage.removeItem('zebra_broadcast_msg')
          }
          if (data.status === 'suspended') {
            window.localStorage.setItem('zebra_suspended', 'true')
            window.localStorage.setItem(
              'zebra_suspend_msg',
              data.status_message || 'Software access has been suspended. Please contact Ahsan Ali Soomro.'
            )
            router.replace('/activate')
          } else {
            window.localStorage.removeItem('zebra_suspended')
            window.localStorage.removeItem('zebra_suspend_msg')
          }
        }
      } catch (err) {
        console.warn('Sidebar license sync notice (working offline):', err.message)
      } finally {
        isSyncing = false
      }
    }

    // 1. Initial startup sync
    syncLicense({ ping_only: false })
    const heartbeat = window.setInterval(() => syncLicense({ ping_only: true }), 5 * 60 * 1000)

    // 2. Auto-sync on internet reconnect with 1-hour cooldown
    const RECONNECT_COOLDOWN_MS = 60 * 60 * 1000 // 1 hour cooldown
    const handleOnline = () => {
      const lastSync = Number(window.localStorage.getItem('zebra_last_sync_time') || 0)
      if (Date.now() - lastSync > RECONNECT_COOLDOWN_MS) {
        syncLicense({ ping_only: true })
      }
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline)
    }

    // 3. Periodic heartbeat telemetry sync (every 24 hours with jitter)
    const HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000 // 24 hours
    const syncInterval = setInterval(() => {
      // Add random jitter up to 5 minutes to avoid synchronized bursts across clients
      const jitterMs = Math.floor(Math.random() * 300000)
      setTimeout(() => {
        syncLicense({ ping_only: true })
      }, jitterMs)
    }, HEARTBEAT_INTERVAL_MS)

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline)
      window.clearInterval(heartbeat)
      }
      clearInterval(syncInterval)
    }
  }, [router])

  const handleLogout = () => {
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem('authToken')
      window.localStorage.removeItem('user')
    }
    router.replace('/login')
  }

  const ADVANCED_MODULE_NAMES = ['AI Advisor', 'Quotations', 'Live Excel', 'Auto Backup']

  const baseMenuItems = [
    'Dashboard',
    'Stock',
    'Stores',
    'Inventory',
    { label: 'Customers', children: ['Customer Ledger'] },
    'Sale Invoice',
    'Purchase Invoice',
    { label: 'Suppliers', children: ['Supplier Ledger'] },
    'Categories',
    'Employees',
    'Billing History',
    'Daily Ledger',
    'Cash Information',
    'Cash in Hand',
    'Bank Management Credit',
    'Bank Management Debit',
    'Report and Analytics',
    'Expenses',
    'Calculator',
    'Import Export Data',
    // 🌟 Advanced Enterprise Modules (Disabled by default - Admin Toggle Only)
    'AI Advisor',
    'Quotations',
    'Live Excel',
    'Auto Backup',
  ]

  const isTabAllowed = (name) => {
    // 1. Check global license module permissions
    // Advanced modules are NEVER included by default in 'ALL'.
    // They must be explicitly granted in allowedTabs array!
    if (ADVANCED_MODULE_NAMES.includes(name)) {
      if (!allowedTabs || !allowedTabs.includes(name)) {
        return false
      }
    } else {
      if (allowedTabs && allowedTabs.length > 0 && !allowedTabs.includes('ALL')) {
        if (!allowedTabs.includes(name)) return false
      }
    }

    // 2. Check per-user account permissions
    if (ADVANCED_MODULE_NAMES.includes(name)) {
      if (userAllowedTabs && !userAllowedTabs.includes('ALL') && !userAllowedTabs.includes(name)) {
        return false
      }
    } else {
      if (userAllowedTabs && userAllowedTabs.length > 0 && !userAllowedTabs.includes('ALL')) {
        if (!userAllowedTabs.includes(name)) return false
      }
    }
    return true
  }

  const menuItems = baseMenuItems.filter((item) => {
    const label = typeof item === 'string' ? item : item.label
    return isTabAllowed(label)
  })

  return (
    <aside
      className={`fixed inset-y-0 left-0 z-50 h-dvh bg-gray-900 text-white w-[min(82vw,18rem)] p-4 pb-6 flex-col overflow-hidden shadow-2xl transition-transform duration-200 md:static md:z-auto md:flex md:h-full md:w-64 md:translate-x-0 md:shadow-none ${isOpen ? 'flex translate-x-0' : 'hidden -translate-x-full md:flex'
        }`}
    >
      <div className="mb-5 flex shrink-0 items-center justify-between">
        <h2 className="text-xl font-bold">Menu</h2>
        <button type="button" onClick={onNavigate} className="rounded-lg px-3 py-1 text-2xl text-gray-300 hover:bg-gray-800 md:hidden" aria-label="Close menu">×</button>
      </div>
      <div className="flex-1 overflow-y-auto max-h-full h-0 pr-1 space-y-2 custom-scrollbar">
        {menuItems.map((item) => {
          if (typeof item === 'string') {
            return (
              <button
                key={item}
                onClick={() => {
                  setActive(item)
                  onNavigate?.()
                }}
                className={`block w-full text-left px-3 py-2 rounded shrink-0 ${
                  active === item ? 'bg-indigo-600' : 'hover:bg-gray-800'
                }`}
              >
                {item}
              </button>
            )
          }

          return (
            <div key={item.label} className="space-y-1">
              <button
                type="button"
                onClick={() => {
                  setActive(item.label)
                  onNavigate?.()
                }}
                className={`block w-full text-left px-3 py-2 rounded shrink-0 ${
                  active === item.label || item.children?.includes(active) ? 'bg-indigo-600' : 'hover:bg-gray-800'
                }`}
              >
                {item.label}
              </button>
              <div className="ml-3 border-l border-gray-700 pl-2">
                {item.children?.map((child) => (
                  <button
                    key={child}
                    type="button"
                    onClick={() => {
                      setActive(child)
                      onNavigate?.()
                    }}
                    className={`block w-full rounded px-3 py-2 text-left text-sm ${
                      active === child ? 'bg-indigo-500 text-white' : 'text-gray-300 hover:bg-gray-800 hover:text-white'
                    }`}
                  >
                    {child}
                  </button>
                ))}
              </div>
            </div>
          )

        })}
      </div>
    </aside>
  )
}
