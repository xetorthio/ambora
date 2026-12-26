import { create } from 'zustand'
import type { RemoteClientInfo } from '@/lib/types'

interface ConnectionStore {
  connectedClients: number
  clients: RemoteClientInfo[]
  /** Pairing URL, including the key the phone needs. */
  serverUrl: string | null
  setConnectedClients: (count: number, clients: RemoteClientInfo[]) => void
  setServerUrl: (url: string) => void
  /** Issue a new key; every paired phone has to scan the QR code again. */
  renewKey: () => Promise<void>
}

export const useConnectionStore = create<ConnectionStore>((set, get) => ({
  connectedClients: 0,
  clients: [],
  serverUrl: null,
  setConnectedClients: (count, clients) => set({ connectedClients: count, clients }),
  setServerUrl: (url) => set({ serverUrl: url }),
  renewKey: async () => {
    const key = await window.api.renewRemoteKey()
    const { serverUrl } = get()
    if (serverUrl) set({ serverUrl: `${serverUrl.split('#')[0]}#${key}` })
  },
}))
