export type DuplicateMode = 'skip' | 'update'

export type CollectionStopReason =
  | 'limit'
  | 'exhausted'
  | 'page_limit'
  | 'detail_budget'
  | 'blocked'
  | 'stopped'
  | 'error'

export type CollectionStartResult =
  | { ok: true; runId: string }
  | { ok: false; error: string; reason?: 'policy-unavailable' }

export interface CollectionStatus {
  phase: 'collecting' | 'enriching' | 'stopping' | 'stopped' | 'done'
  stopReason?: CollectionStopReason
  sharedWorkers?: number
  sharedActive?: number
  detailReserved?: number
  saved: number
  scannedPages?: number
  maxPages?: number
  skippedContacted?: number
  skippedExisting?: number
  skippedSmall?: number
  skippedExcluded?: number
  detailFailed: number
  detailWorkers: number
  detailActive: number
  detailQueued: number
  detailReady: number
  detailCompleted: number
  homepageWorkers: number
  homepageActive: number
  homepageQueued: number
  homepageCompleted: number
  homepageFailed: number
  homepageTimedOut: number
}
