const assert = require('node:assert/strict')
const path = require('node:path')
const initSqlJs = require('sql.js')
const createLoader = require('./helpers/load-ts')

async function main() {
  const { extractSaraminSourceKey } = createLoader()(path.resolve('src/main/core/sources/saraminKey.ts'))

  // 1) Base64 URL encoding normalization (== vs %3D%3D)
  const k1 = extractSaraminSourceKey('https://www.saramin.co.kr/zf_user/company-info/view?csn=abc123==')
  const k2 = extractSaraminSourceKey('https://www.saramin.co.kr/zf_user/company-info/view-inner-recruit?csn=abc123%3D%3D')
  assert.equal(k1, 'saramin:abc123==')
  assert.equal(k2, k1, 'encoded and decoded csn must produce the exact same source_key')
  assert.equal(extractSaraminSourceKey('https://www.saramin.co.kr/zf_user/jobs/relay/view?rec_idx=123'), undefined)

  // 2) Legacy DB schema migration & automatic backfill (including duplicate csn rows + homepage mixed URLs)
  const SQL = await initSqlJs()
  const legacyDb = new SQL.Database()
  legacyDb.run(`
    CREATE TABLE raw_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      source_url TEXT,
      raw_json TEXT NOT NULL,
      collected_at TEXT NOT NULL
    );
    CREATE TABLE companies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_name TEXT NOT NULL,
      main_phone TEXT,
      phone_status TEXT NOT NULL DEFAULT 'unverified',
      address TEXT,
      region_sido TEXT,
      region_sigungu TEXT,
      industry TEXT,
      employee_count INTEGER,
      homepage_url TEXT,
      job_url TEXT,
      biz_reg_no TEXT,
      departments TEXT,
      keyman_candidates TEXT,
      field_sources TEXT,
      raw_record_ids TEXT,
      contacted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `)
  const dupCsnUrl = 'https://www.saramin.co.kr/zf_user/company-info/view?csn=DUPKEY%3D%3D'
  const fsSingle = JSON.stringify({
    company_name: { source: 'saramin', source_url: dupCsnUrl, collected_at: '2026-11-01 10:00:00' },
    main_phone: { source: 'homepage', source_url: 'https://company.test', collected_at: '2026-11-01 10:00:01' }
  })
  const fsAmbiguous = JSON.stringify({
    company_name: { source: 'saramin', source_url: 'https://www.saramin.co.kr/zf_user/company-info/view?csn=AAA==', collected_at: '2026-11-01 10:00:00' },
    address: { source: 'saramin', source_url: 'https://www.saramin.co.kr/zf_user/company-info/view?csn=BBB==', collected_at: '2026-11-01 10:00:00' }
  })
  // Two legacy duplicate rows with same csn, one contacted=1 and one contacted=0
  legacyDb.run(
    `INSERT INTO companies (company_name, phone_status, field_sources, contacted, created_at, updated_at)
     VALUES ('중복기업', 'verified', ?, 0, '2026-11-01 10:00:00', '2026-11-01 10:00:00'),
            ('중복기업', 'verified', ?, 1, '2026-11-02 10:00:00', '2026-11-02 10:00:00'),
            ('모호기업', 'none', ?, 0, '2026-11-02 10:00:00', '2026-11-02 10:00:00')`,
    [fsSingle, fsSingle, fsAmbiguous]
  )
  legacyDb.run(
    `INSERT INTO raw_records (source, source_url, raw_json, collected_at)
     VALUES ('saramin', 'https://www.saramin.co.kr/zf_user/company-info/view?csn=SMALL1%3D%3D', '{"employee_count":15}', '2026-11-05 09:00:00')`
  )
  let disk = Buffer.from(legacyDb.export())
  legacyDb.close()

  let now = '2026-11-10 09:00:00'
  const repo = createLoader({
    'sql.js': { default: async () => SQL },
    fs: {
      existsSync: () => !!disk, readFileSync: () => disk, mkdirSync() {},
      writeFileSync: (_file, bytes) => { disk = Buffer.from(bytes) }
    },
    electron: { app: { getPath: () => '/test' } },
    '../core/time': { nowKst: () => now }
  })(path.resolve('src/main/db/repository.ts'))
  await repo.initDb()

  // Verify backfill results
  const dupState = repo.getCompanyStateBySourceKey('saramin:DUPKEY==')
  assert.equal(dupState.exists, true, 'legacy duplicate rows must backfill without unique failure')
  assert.equal(dupState.contacted, true, 'MAX(contacted) must report contacted=true when any duplicate row is contacted')
  assert.equal(repo.getCompanyById(3).source_key, undefined, 'ambiguous multi-csn row must not be backfilled')
  assert.equal(repo.getRecentEmployeeCountBySourceKey('saramin:SMALL1==', 30), 15,
    'raw_records backfill must enable 30-day employee_count lookup')

  // 3) Pipeline pre-skip, duplicate_mode, 30-day TTL, homepage source_key preservation, stopReason propagation
  const dedup = createLoader({ '../db/repository': repo })(path.resolve('src/main/core/dedup.ts'))
  const pipeline = createLoader({
    '../db/repository': repo,
    './dedup': dedup,
    './sources/homepage': {
      enrichFromHomepage: async () => ({ main_phone: '042-111-2222', source_url: 'https://hp.test', outcome: 'found' })
    },
    '../log/logger': { logger: { startCollectRun() {}, collect() {}, endCollectRun() {} } }
  })(path.resolve('src/main/core/pipeline.ts'))

  const fetched = []
  function makeSource(items, stopAtEnd) {
    return {
      id: 'saramin',
      label: '사람인',
      async *search(_filters, opts) {
        opts.onSearchPage?.(1, 60)
        for (const item of items) {
          const skip = opts.checkPreSkip?.(item)
          if (skip) { opts.onPreSkip?.(skip); continue }
          yield item
        }
        if (stopAtEnd) opts.onSearchStop?.(stopAtEnd.reason, stopAtEnd.message)
      },
      async fetchDetail(ref) {
        fetched.push(ref.source_key ?? ref.name)
        return {
          source: 'saramin',
          source_url: ref.detail_url,
          source_key: ref.source_key,
          company_name: ref.name,
          address: ref._address ?? '대전광역시 유성구 대학로 1',
          employee_count: ref._emp,
          homepage_url: ref._hp,
          collected_at: now
        }
      }
    }
  }

  // Run 1: new company (emp 100), small company (emp 25), legacy contacted dup (DUPKEY==), legacy small (SMALL1==)
  const items1 = [
    { source: 'saramin', id: 'saramin:DUPKEY==', source_key: 'saramin:DUPKEY==', name: '중복기업', detail_url: dupCsnUrl },
    { source: 'saramin', id: 'saramin:SMALL1==', source_key: 'saramin:SMALL1==', name: '기존소규모', detail_url: 'https://www.saramin.co.kr/zf_user/company-info/view?csn=SMALL1==' },
    { source: 'saramin', id: 'saramin:SMALL2==', source_key: 'saramin:SMALL2==', name: '신규소규모', detail_url: 'https://www.saramin.co.kr/zf_user/company-info/view?csn=SMALL2==', _emp: 25 },
    { source: 'saramin', id: 'saramin:NEW1==', source_key: 'saramin:NEW1==', name: '대전신규기업', detail_url: 'https://www.saramin.co.kr/zf_user/company-info/view?csn=NEW1==', _emp: 100, _hp: 'https://hp.test' }
  ]
  const events1 = []
  await pipeline.runPipeline({
    sources: [makeSource(items1, { reason: 'page_limit', message: '목록 페이지 한도 도달(60페이지)' })],
    filters: { max_count: 10, min_employee: 50, duplicate_mode: 'skip' },
    runOptions: { runId: 'r1', delayMs: 0, maxConcurrent: 1, schedulerMode: 'staged' },
    onEvent: e => events1.push(e)
  })
  assert.deepEqual(fetched, ['saramin:SMALL2==', 'saramin:NEW1=='],
    'contacted and cached small companies must be skipped at list stage with 0 detail fetches')
  assert.equal(events1.at(-1).count, 1)
  const finalStatus1 = events1.filter(e => e.type === 'status').at(-1).status
  assert.equal(finalStatus1.stopReason, 'page_limit', 'adapter page_limit stopReason must propagate to status')
  assert.equal(finalStatus1.skippedContacted, 1)
  assert.equal(finalStatus1.skippedSmall, 2)

  // Verify homepage enrichment preserved source_key!
  const savedNew = repo.queryCompanies({ search: '대전신규기업' }).rows[0]
  assert.equal(savedNew.source_key, 'saramin:NEW1==', 'homepage enrichment upsert must preserve source_key')
  assert.equal(savedNew.main_phone, '042-111-2222')

  // Run 2 (same filters, default skip mode): BOTH NEW1== (existing) and SMALL2== (raw_records 25<50) must be skipped with 0 detail fetches!
  fetched.length = 0
  const events2 = []
  await pipeline.runPipeline({
    sources: [makeSource(items1, { reason: 'exhausted', message: '마지막 페이지' })],
    filters: { max_count: 10, min_employee: 50, duplicate_mode: 'skip' },
    runOptions: { runId: 'r2', delayMs: 0, maxConcurrent: 1, schedulerMode: 'staged' },
    onEvent: e => events2.push(e)
  })
  assert.deepEqual(fetched, [], 'on run 2 in skip mode, existing and cached small companies must incur 0 detail fetches')
  const finalStatus2 = events2.filter(e => e.type === 'status').at(-1).status
  assert.equal(finalStatus2.skippedExisting, 1)
  assert.equal(finalStatus2.skippedSmall, 2)
  assert.equal(finalStatus2.skippedContacted, 1)

  // Run 3 (duplicate_mode = 'update' & min_employee lowered to 20):
  // - DUPKEY== (contacted=1) still skipped
  // - SMALL1== (15 < 20) still skipped
  // - SMALL2== (25 >= 20) now PASSES and gets fetched & saved!
  // - NEW1== (existing, contacted=0) gets fetched and updates SAME row ID even with a changed address!
  fetched.length = 0
  const items3 = [
    items1[0],
    items1[1],
    items1[2],
    { ...items1[3], _address: '대전광역시 서구 둔산로 999' }
  ]
  await pipeline.runPipeline({
    sources: [makeSource(items3)],
    filters: { max_count: 10, min_employee: 20, duplicate_mode: 'update' },
    runOptions: { runId: 'r3', delayMs: 0, maxConcurrent: 1, schedulerMode: 'staged' },
    onEvent: () => {}
  })
  assert.deepEqual(fetched, ['saramin:SMALL2==', 'saramin:NEW1=='],
    'lowering min_employee to 20 must re-allow 25-emp company and update mode must re-fetch uncontacted existing company')
  const updatedNew = repo.getCompanyById(savedNew.id)
  assert.equal(updatedNew.address, '대전광역시 서구 둔산로 999', 'source_key dedup must update same row even when address changes')
  assert.equal(repo.queryCompanies({ search: '대전신규기업' }).total, 1, 'no duplicate row created')

  // Run 4 (31 days later -> TTL expired): SMALL1== (15 < 50) must be re-fetched!
  now = '2026-12-12 09:00:00'
  fetched.length = 0
  await pipeline.runPipeline({
    sources: [makeSource([items1[1]])],
    filters: { max_count: 10, min_employee: 50, duplicate_mode: 'skip' },
    runOptions: { runId: 'r4', delayMs: 0, maxConcurrent: 1, schedulerMode: 'staged' },
    onEvent: () => {}
  })
  assert.deepEqual(fetched, ['saramin:SMALL1=='], 'expired (>30d) raw_records employee_count must trigger fresh detail check')

  // Run 5 (deleteAllCompanies clears raw_records too -> SMALL1== re-fetched immediately)
  repo.deleteAllCompanies()
  fetched.length = 0
  await pipeline.runPipeline({
    sources: [makeSource([items1[1]])],
    filters: { max_count: 10, min_employee: 50, duplicate_mode: 'skip' },
    runOptions: { runId: 'r5', delayMs: 0, maxConcurrent: 1, schedulerMode: 'staged' },
    onEvent: () => {}
  })
  assert.deepEqual(fetched, ['saramin:SMALL1=='], 'deleteAllCompanies must clear raw_records cache as well')

  // Run 6 (adapter list-stage block propagates blocked stopReason)
  const eventsBlock = []
  await pipeline.runPipeline({
    sources: [makeSource([], { reason: 'blocked', message: '차단 감지(page=1)' })],
    filters: { max_count: 10, min_employee: 50, duplicate_mode: 'skip' },
    runOptions: { runId: 'r6', delayMs: 0, maxConcurrent: 1, schedulerMode: 'staged' },
    onEvent: e => eventsBlock.push(e)
  })
  assert.ok(eventsBlock.some(e => e.type === 'blocked'), 'list-stage block must emit blocked event')
  assert.equal(eventsBlock.filter(e => e.type === 'status').at(-1).status.stopReason, 'blocked')

  // Run 7 (Astra P1 #1: keyless legacy existing company must be skipped in duplicate_mode='skip' and NOT consume max_count)
  const legacyId = repo.upsertCompany({
    company_name: '키없는기존기업',
    address: '대전광역시 중구 중앙로 1',
    phone_status: 'verified',
    main_phone: '042-222-3333'
  })
  const events7 = []
  await pipeline.runPipeline({
    sources: [makeSource([
      { source: 'saramin', id: 'keyless1', name: '키없는기존기업', detail_url: 'https://www.saramin.co.kr/no-csn-1', _address: '대전광역시 중구 중앙로 1', _emp: 100 },
      { source: 'saramin', id: 'saramin:AFTER_SKIP==', source_key: 'saramin:AFTER_SKIP==', name: '진짜신규기업', detail_url: 'https://www.saramin.co.kr/zf_user/company-info/view?csn=AFTER_SKIP==', _address: '대전광역시 유성구 신성로 2', _emp: 100 }
    ])],
    filters: { max_count: 1, min_employee: 50, duplicate_mode: 'skip' },
    runOptions: { runId: 'r7', delayMs: 0, maxConcurrent: 1, schedulerMode: 'staged' },
    onEvent: e => events7.push(e)
  })
  assert.equal(events7.at(-1).count, 1, 'skipping keyless existing company must allow next brand new company to fill max_count=1')
  assert.equal(repo.queryCompanies({ recent_collection_only: true }).rows[0].company_name, '진짜신규기업')
  assert.equal(repo.getCompanyById(legacyId).collection_run_id, undefined, 'keyless existing company must remain untouched in skip mode')

  // Run 8 (Astra P1 #2: two companies with DIFFERENT source_keys sharing same name+address must NOT merge!)
  await pipeline.runPipeline({
    sources: [makeSource([
      { source: 'saramin', id: 'saramin:ENT_A==', source_key: 'saramin:ENT_A==', name: '동명이인법인', detail_url: 'https://www.saramin.co.kr/zf_user/company-info/view?csn=ENT_A==', _address: '대전광역시 서구 공유오피스 101', _emp: 80 },
      { source: 'saramin', id: 'saramin:ENT_B==', source_key: 'saramin:ENT_B==', name: '동명이인법인', detail_url: 'https://www.saramin.co.kr/zf_user/company-info/view?csn=ENT_B==', _address: '대전광역시 서구 공유오피스 101', _emp: 90 }
    ])],
    filters: { max_count: 10, min_employee: 50, duplicate_mode: 'update' },
    runOptions: { runId: 'r8', delayMs: 0, maxConcurrent: 1, schedulerMode: 'staged' },
    onEvent: () => {}
  })
  const sameNameRows = repo.queryCompanies({ search: '동명이인법인' }).rows
  assert.equal(sameNameRows.length, 2, 'distinct source_keys sharing name+address must be preserved as separate rows')
  assert.deepEqual(new Set(sameNameRows.map(r => r.source_key)), new Set(['saramin:ENT_A==', 'saramin:ENT_B==']))

  repo.closeDb()
  console.log('PASS: source_key normalization, legacy backfill, pre-skip (contacted/existing/30d small-emp), TTL expiry, deleteAll, keyless skip, distinct-key non-merge, source_key dedup & stopReason propagation.')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
