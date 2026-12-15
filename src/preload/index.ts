import { contextBridge, ipcRenderer } from 'electron'
import type { CollectionStartResult, CollectionStatus, DuplicateMode } from '../shared/collection'
import type { CompanyTypeCode } from '../shared/companyTypes'
import type { ExportScope, ExportSummary } from '../shared/export'

export type CollectEvent =
  | { type: 'started'; sourceIds: string[]; targetCount?: number }
  | { type: 'progress'; current: number; total?: number; company_name: string }
  | { type: 'log'; level: 'INFO' | 'WARN' | 'ERROR'; message: string }
  | { type: 'blocked'; source: string }
  | { type: 'status'; status: CollectionStatus }
  | { type: 'enrichment'; completed: number; pending: number }
  | { type: 'done'; count: number; runId: string }

const api = {
  clipboard: {
    writeText: (text: string): Promise<void> => ipcRenderer.invoke('clipboard:writeText', text)
  },

  // --- 수집 ---
  collect: {
    start: (payload: {
      sourceIds: string[]
      filters: {
        keyword?: string
        region_sido?: string
        region_code?: string
        region_sub_codes?: string[]
        industry?: string
        industries?: string[]
        company_types?: CompanyTypeCode[]
        max_count?: number
        min_employee?: number
        duplicate_mode?: DuplicateMode
        exclude_recruitment_agencies?: boolean
        excluded_keywords?: string[]
      }
      options: { delayMs?: number; schedulerMode?: 'reserved' | 'staged' | 'shared' }
    }): Promise<CollectionStartResult> => ipcRenderer.invoke('collect:start', payload),

    stop: () => ipcRenderer.invoke('collect:stop'),

    onEvent: (cb: (evt: CollectEvent) => void) => {
      ipcRenderer.on('collect:event', (_e, evt) => cb(evt))
      return () => { ipcRenderer.removeAllListeners('collect:event') }
    }
  },

  // --- 데이터 ---
  data: {
    query: (q: {
      search?: string
      region_sido?: string
      industry?: string
      phone_status?: string
      limit?: number
      offset?: number
      recent_collection_only?: boolean
    }) => ipcRenderer.invoke('data:query', q),

    getById: (id: number) => ipcRenderer.invoke('data:getById', id),
    delete: (id: number) => ipcRenderer.invoke('data:delete', id),
    deleteAll: () => ipcRenderer.invoke('data:deleteAll'),
    update: (company: unknown) => ipcRenderer.invoke('data:update', company),
    setContacted: (id: number, contacted: boolean) => ipcRenderer.invoke('data:setContacted', id, contacted),
    stats: () => ipcRenderer.invoke('data:stats')
  },

  // --- 내보내기 ---
  export: {
    summary: (): Promise<ExportSummary> => ipcRenderer.invoke('export:summary'),
    csv: (payload: { query?: unknown; fields?: string[]; scope?: ExportScope }) => ipcRenderer.invoke('export:csv', payload),
    xlsx: (payload: { query?: unknown; fields?: string[]; scope?: ExportScope }) => ipcRenderer.invoke('export:xlsx', payload)
  },

  // --- 앱 정보 ---
  app: {
    adapterCatalog: () => ipcRenderer.invoke('app:adapterCatalog'),
    logDir: () => ipcRenderer.invoke('app:logDir'),
    version: () => ipcRenderer.invoke('app:version')
  },

  // --- 자동 업데이트 ---
  updater: {
    onIdle: (cb: () => void) => {
      ipcRenderer.on('update:idle', () => cb())
      return () => ipcRenderer.removeAllListeners('update:idle')
    },
    onAvailable: (cb: (info: { version: string }) => void) => {
      ipcRenderer.on('update:available', (_e, info) => cb(info))
      return () => ipcRenderer.removeAllListeners('update:available')
    },
    onProgress: (cb: (p: { percent: number }) => void) => {
      ipcRenderer.on('update:progress', (_e, p) => cb(p))
      return () => ipcRenderer.removeAllListeners('update:progress')
    },
    onReady: (cb: () => void) => {
      ipcRenderer.on('update:ready', () => cb())
      return () => ipcRenderer.removeAllListeners('update:ready')
    }
  },

  // --- 창 제어 ---
  win: {
    minimize: () => ipcRenderer.send('win:minimize'),
    maximize: () => ipcRenderer.send('win:maximize'),
    close: () => ipcRenderer.send('win:close')
  }
}

contextBridge.exposeInMainWorld('api', api)

// 타입 선언용 (renderer에서 import 없이 window.api 사용)
export type ElectronAPI = typeof api
