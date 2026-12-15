/**
 * 사람인 어댑터 — Phase 1
 * 수집 흐름:
 *   1. 채용공고 검색 결과에서 기업 목록 추출
 *   2. 기업 상세 페이지에서 대표번호·주소·업종·근로자수 파싱
 */
import { Page } from 'playwright'
import { SourceAdapter, Filters, RunOptions, CompanyRef, RawRecord } from './types'
import { newPage, cleanText } from '../browser'
import { isBlockedResponse, sleep, abortError } from '../rateLimiter'
import { logger } from '../../log/logger'
import { nowKst } from '../time'
import { SARAMIN_REGION_MAP } from './regions'
import { SARAMIN_JOB_CAT } from './saraminIndustry'
import { recruitmentAgencyReason } from '../companyExclusion'
import { excludedKeywordReason } from '../../../shared/exclusionKeywords'
import { readSaraminAgencyNotice } from './saraminAgency'
import { extractSaraminSourceKey } from './saraminKey'

const BASE = 'https://www.saramin.co.kr'
const MAX_SEARCH_PAGES = 60
const MIN_LIST_PAGE_DELAY_MS = 2000
const MIN_DETAIL_BUDGET = 400
const blockedPages = new WeakSet<Page>()

type CompanyDetail = {
  main_phone?: string
  representative_name?: string
  address?: string
  industry?: string
  company_type?: string
  business_description?: string
  recruitment_agency_evidence?: string
  employee_count?: number
  homepage_url?: string
  biz_reg_no?: string
  departments?: string[]
}

// ──────────────────────────────────────────────
// Helper
// ──────────────────────────────────────────────
/** goto 후 실제 콘텐츠가 있는지 확인 (타임아웃 포함) */
async function safeGoto(page: Page, url: string, opts: RunOptions, referer?: string, markRequestStart?: () => void | Promise<void>): Promise<void> {
  if (opts.signal?.aborted) throw abortError()
  await opts.beforeRequest?.(opts.signal)
  try {
    await markRequestStart?.()
    if (opts.signal?.aborted) throw abortError()
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000, referer })
    if (response && [403, 429].includes(response.status())) blockedPages.add(page)
  } catch {
    // 타임아웃이어도 이미 로드된 콘텐츠 활용
  }
  if (opts.signal?.aborted) throw abortError()
}

async function checkBlocked(page: Page): Promise<boolean> {
  if (blockedPages.has(page)) return true
  const url = page.url()
  if (url.includes('HTTP_BAD_REQUEST') || url.includes('error/') || url === 'about:blank' || url.startsWith('chrome-error://')) {
    return true
  }
  try {
    const text = await page.content()
    return isBlockedResponse(text)
  } catch {
    return true
  }
}

function buildSearchUrl(filters: Filters, pageNum: number): string {
  // /jobs/list/domestic — 사람인 직무별 채용공고 목록
  // cat_mcls=data-mcls_cd_no (실측값), search_done=y 필수
  const params = new URLSearchParams({
    search_done: 'y',
    panel_count: 'y',
    preview: 'y',
    // 최신순 고정(실측 파라미터): 기본 추천순(RL)은 페이지를 넘기는 사이 순서가 뒤섞여
    // 페이지 경계에서 항목이 누락될 수 있다. 최신순(RD)은 새 공고가 맨 위에 붙을 뿐이라
    // 기존 항목은 뒤 페이지로 밀리기만 하고(중복은 seenNames로 걸러짐) 누락되지 않는다.
    sort: 'RD',
    // 페이지당 100건(실측 최대값) — 페이지 전환 횟수를 줄여 경계 누락 가능성 자체를 축소
    page_count: '100',
    page: String(pageNum)
  })
  // 지역: 시/군/구가 선택되면 loc_cd만 보낸다.
  // 실측 확인 사항 — loc_cd가 있으면 loc_mcd는 무시되고,
  // 다중 선택은 콤마 결합이어야 한다(loc_cd[]= 배열 형식은 결과가 0건이 된다).
  const subCodes = filters.region_sub_codes?.filter(Boolean) ?? []
  if (subCodes.length > 0) {
    params.set('loc_cd', subCodes.join(','))
  } else {
    const mcd = filters.region_code
      ?? (filters.region_sido ? SARAMIN_REGION_MAP[filters.region_sido] : undefined)
    if (mcd) params.set('loc_mcd', mcd)
  }
  const industries = filters.industries ?? (filters.industry ? [filters.industry] : [])
  const industryCodes = Array.from(new Set(industries.map(label => SARAMIN_JOB_CAT[label]).filter(Boolean)))
  if (industryCodes.length) params.set('cat_mcls', industryCodes.join(','))
  const companyTypes = Array.from(new Set(filters.company_types?.filter(Boolean) ?? []))
  if (companyTypes.length) params.set('company_type', companyTypes.join(','))
  if (filters.keyword) params.set('searchword', filters.keyword)
  return `${BASE}/zf_user/jobs/list/domestic?${params.toString()}`
}

interface CompanyEntry {
  name: string
  sourceKey?: string
  companyPageUrl: string | null
  jobPageUrl: string
  industryHint?: string   // 검색 결과에서 보이는 업종 힌트
  recruitment_agency_evidence?: string
}

/** 페이지 추출 결과 + 수지 검증용 통계.
 *  링크수 = 기업수 + 이름누락 + 페이지내중복 이 항상 성립해야 한다. */
interface ExtractResult {
  entries: CompanyEntry[]
  linkCount: number       // 페이지 내 기업 프로필 링크 총수
  emptyNameCount: number  // 이름을 못 읽어 버린 링크 수 (0이 아니면 파싱 누락 의심)
  pageDupCount: number    // 페이지 내 동일 기업 중복 (같은 회사의 복수 공고 — 정상)
}

async function extractCompaniesFromSearchPage(page: Page): Promise<ExtractResult> {
  return page.evaluate((base: string) => {
    const results: CompanyEntry[] = []
    const seen = new Set<string>()
    let emptyNameCount = 0
    let pageDupCount = 0

    // 전체 채용정보 공고 리스트: #default_list_wrap section.list_recruiting > div.list_body
    const searchScope: ParentNode =
      document.querySelector('#default_list_wrap section.list_recruiting > div.list_body') ??
      document.querySelector('#default_list_wrap section.list_recruiting') ??
      document.querySelector('.list_recruiting') ??
      document

    const corpLinks = Array.from(
      searchScope.querySelectorAll('a[href*="view-inner-recruit"]')
    ) as HTMLAnchorElement[]

    corpLinks.forEach(a => {
      const name = (a.textContent || '').replace(/\s+/g, ' ').trim()
      if (!name || name.length < 2) { emptyNameCount++; return }

      const rawHref = a.href || ''
      const companyHref = rawHref.startsWith('http') ? rawHref : base + rawHref
      let sourceKey: string | undefined
      try {
        const csn = new URL(companyHref, base).searchParams.get('csn')?.trim()
        if (csn) sourceKey = `saramin:${csn}`
      } catch { /* 잘못된 URL은 이름 기준으로 폴백 */ }

      const dedupKey = sourceKey ?? name
      if (seen.has(dedupKey)) { pageDupCount++; return }
      seen.add(dedupKey)

      // view-inner-recruit → view (상세 파싱 가능한 기업 프로필 페이지)
      const companyPageUrl = companyHref.replace('view-inner-recruit', 'view')

      // 같은 카드 내 채용공고 링크 찾기 (전화번호 보조용)
      const item = a.closest('.box_item, [class*="box_item"], li')
      const jobLink = item?.querySelector('a[href*="recruit/view"], a[href*="jobs/view"]') as HTMLAnchorElement | null
      const jobPageUrl = jobLink?.href || companyHref

      // 직무분야(.job_sector)는 회사 업종이 아니다. 기업 업종/채용대행 표식만 사용한다.
      const sectorEl = item?.querySelector('.company_industry, .corp_industry, .recruit_type, .job_type')
      const industryHint = sectorEl
        ? (sectorEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60) || undefined
        : undefined

      // 회사명 주변의 독립된 표시만 읽는다. 공고 제목·직무·페이지 메뉴는 대상이 아니다.
      const companyArea = a.closest('.company_nm, .corp_name, .company_name') ?? a.parentElement
      const agencyBadge = Array.from(companyArea?.querySelectorAll('span, em, i, b, strong') ?? [])
        .map(el => (el.textContent ?? '').replace(/\s+/g, '').trim())
        .find(text => /^(헤드헌팅|파견[·ㆍ/]도급[·ㆍ/]대행)$/.test(text))

      results.push({ name, sourceKey, companyPageUrl, jobPageUrl, industryHint,
        recruitment_agency_evidence: agencyBadge ? `사람인 회사 표시: ${agencyBadge}` : undefined })
    })
    return { entries: results, linkCount: corpLinks.length, emptyNameCount, pageDupCount }
  }, BASE)
}

/** 목록 페이지 로드 + 추출. 고정 대기 대신 리스트 링크가 실제 렌더될 때까지 대기한다. */
async function loadAndExtract(page: Page, url: string, opts: RunOptions): Promise<ExtractResult> {
  await safeGoto(page, url, opts)
  await page.waitForSelector('a[href*="view-inner-recruit"]', { timeout: 10000 }).catch(() => undefined)
  await page.waitForTimeout(300)
  return extractCompaniesFromSearchPage(page)
}

async function parseCompanyPage(page: Page): Promise<CompanyDetail> {
  return page.evaluate((): CompanyDetail => {
    const detail: CompanyDetail = {}

    const clean = (el: Element | null) =>
      (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
    const parseEmployeeCount = (text: string): number | undefined => {
      if (!text || /\d\s*[~～-]\s*\d/.test(text)) return undefined
      const m = text.match(/(\d[\d,]*)\s*명/) ?? text.match(/^(\d[\d,]*)$/)
      if (!m) return undefined
      const n = parseInt(m[1].replace(/,/g, ''), 10)
      return Number.isFinite(n) && n > 0 ? n : undefined
    }

    // ── dl 형식: 페이지 전체 dl dt 순회 ──
    document.querySelectorAll('dl dt').forEach(dtEl => {
      const dt = clean(dtEl)
      if (!dt || /사람인|사내동호회/i.test(dt)) return

      let ddEl: Element | null = dtEl.nextElementSibling
      while (ddEl && ddEl.tagName !== 'DD') ddEl = ddEl.nextElementSibling
      const dd = clean(ddEl)
      if (!dd) return

      if (/전화|대표.*번호|연락처|TEL/.test(dt) && !detail.main_phone) {
        detail.main_phone = dd
      } else if (/^(대표자(?:명)?|대표이사|대표명|CEO)[:：]?$/i.test(dt.replace(/\s/g, '')) && !detail.representative_name) {
        detail.representative_name = dd
      } else if (/주소|소재지/.test(dt) && !detail.address) {
        detail.address = dd.replace(/지도보기/g, '').trim()
      } else if (/업종|산업/.test(dt) && !detail.industry) {
        detail.industry = dd
      } else if (/^(기업형태|기업규모|회사형태)[:：]?$/.test(dt.replace(/\s/g, '')) && !detail.company_type) {
        detail.company_type = dd
      } else if (/주요사업|사업내용|사업분야/.test(dt) && !detail.business_description) {
        detail.business_description = dd
      } else if (/사원수|근로자|직원|임직원/.test(dt) && !detail.employee_count) {
        detail.employee_count = parseEmployeeCount(dd)
      } else if (/홈페이지|homepage/i.test(dt) && !detail.homepage_url) {
        const a = ddEl?.querySelector('a') as HTMLAnchorElement | null
        detail.homepage_url = a?.href ?? (dd.startsWith('http') ? dd : undefined)
      } else if (/사업자.*등록/.test(dt) && !detail.biz_reg_no) {
        const n = dd.replace(/[^0-9]/g, '')
        if (n.length >= 10) detail.biz_reg_no = n
      }
    })

    // 기업형태는 요약 카드의 툴팁에 전체 분류가 있고 제목에는 대표 분류만 표시된다.
    if (!detail.company_type) {
      document.querySelectorAll('.company_summary_item').forEach(item => {
        if (detail.company_type || clean(item.querySelector('.company_summary_desc')) !== '기업형태') return
        const tooltip = clean(item.querySelector('.tooltip_company_type .TipTxt'))
        const fullType = /^기업형태\s*[:：]/.test(tooltip) ? tooltip.replace(/^기업형태\s*[:：]\s*/, '').trim() : ''
        detail.company_type = fullType || clean(item.querySelector('.company_summary_tit')) || undefined
      })
    }

    // ── 사람인 요약 카드 (숫자가 위, 라벨이 아래인 구조) ──
    // 예: <em>10 명</em><span>사원수</span>
    if (!detail.employee_count) {
      const bodyText = document.body?.innerText ?? ''
      const m = bodyText.match(/(\d[\d,]*)\s*명\s*\n?\s*사원수/)
             ?? bodyText.match(/사원수\s*\n?\s*(\d[\d,]*)\s*명/)
      if (m) {
        const n = parseInt(m[1].replace(/,/g, ''), 10)
        if (Number.isFinite(n) && n > 0) detail.employee_count = n
      }
    }

    // ── table th/td fallback ──
    if (!detail.employee_count || !detail.address || !detail.industry || !detail.company_type || !detail.business_description || !detail.representative_name) {
      document.querySelectorAll('table tr').forEach(tr => {
        const th = clean(tr.querySelector('th'))
        const td = clean(tr.querySelector('td'))
        if (!th || !td) return
        if (!detail.employee_count && /사원수|근로자|직원|임직원/.test(th)) {
          detail.employee_count = parseEmployeeCount(td)
        }
        if (!detail.representative_name && /^(대표자(?:명)?|대표이사|대표명|CEO)[:：]?$/i.test(th.replace(/\s/g, ''))) detail.representative_name = td
        if (!detail.address && /주소|소재지/.test(th)) {
          detail.address = td.replace(/지도보기/g, '').trim()
        }
        if (!detail.industry && /업종|산업/.test(th)) detail.industry = td
        if (!detail.company_type && /^(기업형태|기업규모|회사형태)[:：]?$/.test(th.replace(/\s/g, ''))) detail.company_type = td
        if (!detail.business_description && /주요사업|사업내용|사업분야/.test(th)) detail.business_description = td
      })
    }

    // ── 전화번호: 페이지 전체에서 패턴 탐색 (dt에 없을 때) ──
    if (!detail.main_phone) {
      const bodyText = document.body?.textContent ?? ''
      const phoneRe = /(?:대표번호|代表番号|전화|TEL)[^\d]*((?:\+?82[-\s]?)?(?:0?2|0?[3-9]\d|0?70)[-\s]?\d{3,4}[-\s]?\d{4}|\d{4}[-\s]?\d{4}|1[5678]\d{2}[-\s]?\d{4})/i
      const m = bodyText.match(phoneRe)
      if (m) detail.main_phone = m[1].replace(/\s/g, '-')
    }

    // ── 홈페이지 링크 보완 ──
    if (!detail.homepage_url) {
      const a = document.querySelector('[class*="homepage"] a, [class*="website"] a') as HTMLAnchorElement | null
      if (a) detail.homepage_url = a.href
    }

    return detail
  })
}

async function parseJobDetailForCompany(page: Page): Promise<CompanyDetail> {
  return page.evaluate((): CompanyDetail => {
    const detail: CompanyDetail = {}

    // 근무부서: 채용공고 요약 dl 테이블에서만 가져옴
    const depts: string[] = []
    document.querySelectorAll('.jv_summary dl, .jv_cont .jv_summary dl').forEach(row => {
      const dt = (row.querySelector('dt')?.textContent ?? '').replace(/\s+/g, ' ').trim()
      if (/근무부서|담당부서|부서/.test(dt)) {
        const dd = (row.querySelector('dd')?.textContent ?? '').replace(/\s+/g, ' ').trim()
        if (dd && dd.length < 30 && !depts.includes(dd)) depts.push(dd)
      }
    })
    if (depts.length > 0) detail.departments = depts

    // 연락처 및 주소
    const section = document.querySelector(
      '.company_info_box, .recruiter_info, .company_detail, [class*="corp_info"]'
    )
    if (!section) return detail
    section.querySelectorAll('dl dt, table th').forEach(label => {
      const key = (label.textContent ?? '').replace(/\s+/g, ' ').trim()
      const value = (label.nextElementSibling?.textContent ?? '').replace(/\s+/g, ' ').trim()
      if (/^(대표자(?:명)?|대표이사|대표명|CEO)[:：]?$/i.test(key.replace(/\s/g, '')) && !detail.representative_name) detail.representative_name = value
      if (/주소|소재지/.test(key) && !detail.address) detail.address = value.replace(/지도보기/g, '').trim()
      if (/업종|산업/.test(key) && !detail.industry) detail.industry = value
      if (/^(기업형태|기업규모|회사형태)[:：]?$/.test(key.replace(/\s/g, '')) && !detail.company_type) detail.company_type = value
      if (/주요사업|사업내용|사업분야/.test(key) && !detail.business_description) detail.business_description = value
    })
    const text = section.textContent ?? ''
    const phoneMatch = text.match(
      /(?:대표번호|전화|TEL)[^0-9]*((?:\+?82[-\s]?)?(?:0?2|0?[3-9]\d|0?70)[-\s]?\d{3,4}[-\s]?\d{4}|[0-9]{4}[-\s]?[0-9]{4}|1[0-9]{3}[-\s]?[0-9]{4})/i
    )
    if (phoneMatch) detail.main_phone = phoneMatch[1]
    const addrEl = section.querySelector('[class*="address"], .addr, .location')
    if (addrEl && !detail.address) detail.address = (addrEl.textContent ?? '').replace(/\s+/g, ' ').trim().replace(/지도보기/g, '').trim()
    return detail
  })
}

async function visitDetailPage<T>(url: string, opts: RunOptions, read: (page: Page) => Promise<T>, referer?: string): Promise<T> {
  const run = async (markRequestStart?: () => void | Promise<void>) => {
    const page = await newPage(opts.signal)
    try {
      await safeGoto(page, url, { ...opts, beforeRequest: opts.schedulePage ? undefined : opts.beforeRequest }, referer, markRequestStart)
      await page.waitForSelector('dl dt, table th, .company_summary, .jv_summary', { timeout: 2500 }).catch(() => undefined)
      return await read(page)
    } finally { await page.close() }
  }
  return opts.schedulePage ? opts.schedulePage(url, run, opts.signal) : run()
}

async function parseJobPhone(page: Page): Promise<string | null> {
  return page.evaluate((): string | null => {
    const bodyText = document.body?.textContent ?? ''
    // 접수방법·담당자·회사 연락처 영역에서 전화번호 패턴 탐색
    const re = /(?:전화|연락처|TEL|담당자)[^0-9\n]{0,10}((?:\+?82[-\s]?)?(?:0?2|0?[3-9]\d|0?70)[-\s]?\d{3,4}[-\s]?\d{4}|1[5678]\d{2}[-\s]?\d{4})/i
    const m = bodyText.match(re)
    if (m && !m[1].includes('6226-5000') && !m[1].includes('2025-4733')) return m[1].replace(/\s/g, '-')

    // 페이지 전체에서 전화번호 패턴 (유선/070/1588류)
    const re2 = /\b((?:\+?82[-.\s]?)?(?:0?2|0?[3-9]\d|0?70)[-\s]?\d{3,4}[-\s]?\d{4}|1[5678]\d{2}[-\s]?\d{4})\b/ig
    const matches = Array.from(bodyText.matchAll(re2))
    for (const match of matches) {
      const num = match[1].replace(/\s/g, '-')
      // 사람인 고객센터 번호 및 팩스 제외
      if (!num.includes('6226-5000') && !num.includes('2025-4733')) {
         const index = match.index ?? 0
         const prefix = bodyText.substring(Math.max(0, index - 15), index).toLowerCase()
         const isFax = /fax|팩스|f\s*a\s*x/.test(prefix)
         if (!isFax) return num
      }
    }
    return null
  })
}

// ──────────────────────────────────────────────
// 어댑터
// ──────────────────────────────────────────────
export const saraminAdapter: SourceAdapter = {
  id: 'saramin',
  label: '사람인',

  async *search(filters: Filters, opts: RunOptions): AsyncIterable<CompanyRef> {
    const page = await newPage(opts.signal)
    const maxCount = Math.max(1, filters.max_count ?? 200)
    // 목록 사전 스킵을 통과해 실제 상세 조회로 넘기는 후보 예산(목록 스캔은 별도 페이지 상한 적용).
    const detailBudget = Math.max(MIN_DETAIL_BUDGET, maxCount * 2)
    let yielded = 0
    let pageNum = 1
    const seenKeys = new Set<string>()

    // 수지 검증용 누계:
    //   links = 기업 + 이름누락 + 페이지내중복
    //   기업  = yield + 페이지간중복 + 제외(헤드헌팅) + 제외(키워드) + 사전스킵
    let sumLinks = 0
    let sumCompanies = 0
    let sumEmptyName = 0
    let sumPageDup = 0
    let sumCrossDup = 0
    let sumExcluded = 0
    let sumExcludedKeyword = 0
    let sumPreSkipped = 0
    // 소비자(파이프라인)가 먼저 끊으면 finally만 실행되므로 이 값이 기본 사유가 된다
    let endReason = '소비자 중단(최대 저장 건수 도달 또는 사용자 중지)'

    try {
      // 메인 페이지 방문으로 세션/쿠키 확보
      logger.collect('INFO', 'saramin: 메인 페이지 방문 (세션 초기화)')
      await safeGoto(page, BASE, opts)
      try {
        await page.waitForFunction(() => document.body && document.body.innerHTML.length > 1000, { timeout: 10000 })
      } catch { /* 무시 */ }

      while (yielded < detailBudget && pageNum <= MAX_SEARCH_PAGES && !opts.signal?.aborted) {
        opts.onSearchPage?.(pageNum, MAX_SEARCH_PAGES)
        const url = buildSearchUrl(filters, pageNum)
        // 지역·업종 필터가 실제 요청에 실렸는지 사후 확인할 수 있도록 URL을 함께 남긴다
        logger.collect('INFO', `saramin search page=${pageNum} url=${url}`)

        let ext = await loadAndExtract(page, url, opts)

        if (await checkBlocked(page)) {
          endReason = `차단 감지(page=${pageNum})`
          logger.collect('WARN', 'saramin: 차단 감지 — 검색 중단')
          opts.onLog?.('WARN', '사람인 차단 감지 — 수집이 중단되었습니다. 잠시 후 다시 시도하세요.')
          opts.onSearchStop?.('blocked', endReason)
          break
        }

        // 0건이면 일시적 렌더 실패일 수 있으므로 1회 재시도 후 판정
        // (진짜 마지막 페이지는 보통 hasNext=false로 끝나므로 여기 도달 자체가 이상 신호)
        if (ext.entries.length === 0) {
          logger.collect('WARN', `saramin: page=${pageNum} 0건 — 5초 후 재시도`)
          await sleep(5000, opts.signal)
          ext = await loadAndExtract(page, url, opts)
          if (await checkBlocked(page)) {
            endReason = `차단 감지(page=${pageNum} 재시도)`
            logger.collect('WARN', 'saramin: 차단 감지 — 검색 중단')
            opts.onLog?.('WARN', '사람인 차단 감지 — 수집이 중단되었습니다. 잠시 후 다시 시도하세요.')
            opts.onSearchStop?.('blocked', endReason)
            break
          }
          if (ext.entries.length === 0) {
            endReason = `빈 페이지(재시도 후에도 0건, page=${pageNum})`
            logger.collect('INFO', `saramin: page=${pageNum} 재시도에도 0건 — 종료`)
            opts.onSearchStop?.('exhausted', endReason)
            break
          }
        }

        sumLinks += ext.linkCount
        sumCompanies += ext.entries.length
        sumEmptyName += ext.emptyNameCount
        sumPageDup += ext.pageDupCount

        let crossDup = 0
        let excluded = 0
        let excludedKeyword = 0
        let preSkipped = 0
        for (const c of ext.entries) {
          if (yielded >= detailBudget || opts.signal?.aborted) break
          const dedupKey = c.sourceKey ?? c.name
          if (seenKeys.has(dedupKey)) { crossDup++; sumCrossDup++; continue }
          seenKeys.add(dedupKey)

          // 1) 이름 또는 검색 결과 업종 힌트로 헤드헌팅 업체 조기 제외
          const exclusionReason = filters.exclude_recruitment_agencies !== false
            ? recruitmentAgencyReason({ company_name: c.name, industry: c.industryHint,
              recruitment_agency_evidence: c.recruitment_agency_evidence }) : undefined
          if (exclusionReason) {
            excluded++
            sumExcluded++
            opts.onPreSkip?.('agency')
            logger.collect('INFO', `saramin: 제외(헤드헌팅/파견) name=${c.name} reason=${exclusionReason}`)
            opts.onLog?.('INFO', `제외(헤드헌팅·채용대행): ${c.name} (${exclusionReason})`)
            continue
          }

          // 2) 회사명·목록 업종 힌트 기준 제외 키워드 조기 제외
          const keywordReason = excludedKeywordReason(
            { company_name: c.name, industry: c.industryHint },
            filters.excluded_keywords
          )
          if (keywordReason) {
            excludedKeyword++
            sumExcludedKeyword++
            opts.onPreSkip?.('keyword')
            logger.collect('INFO', `saramin: 사전제외(키워드) name=${c.name} reason=${keywordReason}`)
            continue
          }

          const ref: CompanyRef = {
            source: 'saramin',
            id: c.sourceKey ?? c.name,
            source_key: c.sourceKey,
            name: c.name,
            detail_url: c.companyPageUrl ?? c.jobPageUrl,
            job_url: c.jobPageUrl,
            recruitment_agency_evidence: c.recruitment_agency_evidence
          }

          // 3) DB 기반 사전 스킵 (연락 완료 · 기수집 · 최근 30일 내 사원수 미달)
          const preSkipReason = opts.checkPreSkip?.(ref)
          if (preSkipReason) {
            preSkipped++
            sumPreSkipped++
            opts.onPreSkip?.(preSkipReason)
            logger.collect('DEBUG', `saramin: 사전스킵(${preSkipReason}) name=${c.name} key=${c.sourceKey ?? '-'}`)
            continue
          }

          yield ref
          yielded++
        }

        logger.collect('INFO',
          `saramin: page=${pageNum} links=${ext.linkCount} 기업=${ext.entries.length}` +
          ` 이름누락=${ext.emptyNameCount} 페이지내중복=${ext.pageDupCount}` +
          ` 페이지간중복=${crossDup} 제외(헤드헌팅)=${excluded} 제외(키워드)=${excludedKeyword}` +
          ` 사전스킵=${preSkipped} 누적yield=${yielded}/${detailBudget}`)
        opts.onLog?.('INFO',
          `사람인 ${pageNum}페이지: 기업 ${ext.entries.length}개` +
          (preSkipped > 0 ? ` (사전스킵 ${preSkipped}개)` : '') +
          ` · 상세 후보 누적 ${yielded}/${detailBudget}개`)

        if (yielded >= detailBudget) {
          endReason = `상세 조회 한도 도달(후보 ${yielded}/${detailBudget}건)`
          opts.onSearchStop?.('detail_budget', endReason)
          break
        }

        const hasNext = await page.evaluate((pNum: number) => {
          // 1. PageBox / pagination 내부의 다음 페이지 번호 확인
          const pageButtons = Array.from(document.querySelectorAll('.PageBox button, .PageBox a, .pagination a'))
          const nextExists = pageButtons.some(el => {
            const p = el.getAttribute('page') || el.textContent?.trim()
            return p === String(pNum + 1)
          })
          if (nextExists) return true

          // 2. PageBox / pagination 내부의 활성화된 '다음' 묶음 버튼만 확인 (배너 슬라이더 .next 오탐 방지)
          const nextBtn = document.querySelector(
            '.PageBox .BtnNext:not([disabled]):not(.disabled), .PageBox .btn_next:not([disabled]):not(.disabled), .pagination .btn_next:not([disabled]):not(.disabled)'
          )
          return !!nextBtn
        }, pageNum)
        if (!hasNext) {
          endReason = `마지막 페이지(page=${pageNum})`
          logger.collect('INFO', `saramin: No more pages after ${pageNum}`)
          opts.onSearchStop?.('exhausted', endReason)
          break
        }

        if (pageNum >= MAX_SEARCH_PAGES) {
          endReason = `목록 페이지 한도 도달(${MAX_SEARCH_PAGES}페이지)`
          logger.collect('INFO', `saramin: reached page limit ${MAX_SEARCH_PAGES}`)
          opts.onSearchStop?.('page_limit', endReason)
          break
        }

        pageNum++
        // 목록 페이징은 사전 스킵으로 상세 조회 없이 연속 이동할 수 있으므로 최소 2초 고정 간격 유지
        await sleep(Math.max(opts.delayMs ?? 0, MIN_LIST_PAGE_DELAY_MS) + Math.random() * 500, opts.signal)
      }
    } finally {
      // 수지 요약 — 누락 여부 산식 검증:
      //   links = 기업 + 이름누락 + 페이지내중복
      //   기업  = yield + 페이지간중복 + 제외(헤드헌팅) + 제외(키워드) + 사전스킵
      logger.collect('INFO',
        `saramin 검색 종료: pages=${pageNum} links=${sumLinks} 기업=${sumCompanies}` +
        ` yield=${yielded} 이름누락=${sumEmptyName} 페이지내중복=${sumPageDup}` +
        ` 페이지간중복=${sumCrossDup} 제외(헤드헌팅)=${sumExcluded} 제외(키워드)=${sumExcludedKeyword}` +
        ` 사전스킵=${sumPreSkipped} 사유=${endReason}`)
      opts.onLog?.('INFO', `사람인 검색 종료 — ${endReason} (${pageNum}페이지, 기업 ${sumCompanies}개 확인, 사전스킵 ${sumPreSkipped}개)`)
      await page.close()
    }
  },

  async fetchDetail(ref: CompanyRef, opts: RunOptions): Promise<RawRecord> {
    const now = nowKst()
    const blockedRaw = () => ({ ...makeRaw(ref.name, ref.detail_url, {}, now), extra: { html: 'access denied' } })
    const readProfile = (url: string, forceCompany = false, referer?: string) => visitDetailPage(url, opts, async page => {
      if (await checkBlocked(page)) return { detail: {} as CompanyDetail, url: page.url(), blocked: true, companyUrl: undefined as string | undefined }
      const notice = ref.recruitment_agency_evidence ?? await page.evaluate(readSaraminAgencyNotice, ref.name)
      const isCompanyPage = forceCompany || await page.evaluate(() =>
        !!document.querySelector('.company_summary, .company_info, .corporate_info, [class*="company_profile"]'))
      const companyUrl = !isCompanyPage ? await page.evaluate((base: string) => {
        const a = document.querySelector('.company_info .corp_link a, .recruiter_info .corp_name a, [class*="corp_name"] a') as HTMLAnchorElement | null
        return a ? (a.href.startsWith('http') ? a.href : base + a.href) : undefined
      }, BASE) : undefined
      const detail = isCompanyPage ? await parseCompanyPage(page) : companyUrl ? {} : await parseJobDetailForCompany(page)
      detail.recruitment_agency_evidence = notice
      // 사원수 누락 시 실제 dt/th 라벨 로깅 (처음 3건만)
      if (!detail.employee_count) {
        const empDiag = await page.evaluate(() => {
          const dtLabels = Array.from(document.querySelectorAll('dl dt')).map(el => (el.textContent ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean)
          const thLabels = Array.from(document.querySelectorAll('th')).map(el => (el.textContent ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean)
          return { dtLabels, thLabels }
        })
        logger.collect('DEBUG', `[EMP_DIAG] name=${ref.name} dt=${JSON.stringify(empDiag.dtLabels)} th=${JSON.stringify(empDiag.thLabels)}`)
      }

      // 셀렉터 진단: phone, address 둘 다 없을 때
      if (!detail.main_phone && !detail.address) {
        const diagHtml = await page.evaluate(() => {
          const url = location.href
          // 주요 구조 정보
          const selCheck: Record<string, number> = {}
          const toCheck = [
            '.company_summary', '.company_info', '.corporate_info',
            '[class*="company_profile"]', '[class*="corp_info"]',
            '.info_group', '.info_table', 'dl', 'table',
            '[class*="company_view"]', '.company_view',
            '.basic_info', '[class*="basic_info"]'
          ]
          toCheck.forEach(s => { selCheck[s] = document.querySelectorAll(s).length })

          // 첫 번째 dl의 dt 목록
          const dtTexts: string[] = []
          document.querySelectorAll('dl dt').forEach(el => {
            const t = (el.textContent || '').replace(/\s+/g, ' ').trim()
            if (t && !dtTexts.includes(t)) dtTexts.push(t)
          })

          // 첫 번째 th 목록
          const thTexts: string[] = []
          document.querySelectorAll('th').forEach(el => {
            const t = (el.textContent || '').replace(/\s+/g, ' ').trim()
            if (t && !thTexts.includes(t)) thTexts.push(t)
          })

          return { url, selCheck, dtTexts: dtTexts.slice(0, 20), thTexts: thTexts.slice(0, 20) }
        })
        // dt → 다음형제 태그 + 값 쌍
        const dtPairs = await page.evaluate(() => {
          const pairs: string[] = []
          document.querySelectorAll('dl dt').forEach(dtEl => {
            const dt = (dtEl.textContent ?? '').replace(/\s+/g, ' ').trim()
            let sib: Element | null = dtEl.nextElementSibling
            const sibTag = sib?.tagName ?? 'null'
            const sibText = (sib?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
            pairs.push(`${dt} → [${sibTag}] ${sibText}`)
          })
          return pairs
        })
        logger.collect('WARN', `[DIAG] url=${diagHtml.url}`)
        logger.collect('WARN', `[DIAG] sel=${JSON.stringify(diagHtml.selCheck)}`)
        logger.collect('WARN', `[DIAG] dtPairs=${JSON.stringify(dtPairs)}`)
      }

      return { detail, url: page.url(), blocked: false, companyUrl }
    }, referer)
    let profile = await readProfile(ref.detail_url)
    if (profile.blocked) return blockedRaw()
    const initialNotice = profile.detail.recruitment_agency_evidence
    if (profile.companyUrl) profile = await readProfile(profile.companyUrl, true, profile.url)
    if (profile.blocked) return blockedRaw()
    const detail = profile.detail
    const sourceKey = ref.source_key ?? extractSaraminSourceKey(ref.detail_url) ?? extractSaraminSourceKey(profile.url)
    detail.recruitment_agency_evidence = initialNotice ?? detail.recruitment_agency_evidence
    const excluded = opts.filters?.exclude_recruitment_agencies !== false && recruitmentAgencyReason({ company_name: ref.name, ...detail })
    const tooSmall = opts.filters?.min_employee && detail.employee_count != null && detail.employee_count < opts.filters.min_employee
    const excludedKeyword = excludedKeywordReason({ company_name: ref.name, ...detail }, opts.filters?.excluded_keywords)
    if (excluded || tooSmall || excludedKeyword) return makeRaw(ref.name, ref.detail_url, detail, now, ref.job_url, sourceKey)

    let sourceUrl = profile.url
    if (!detail.main_phone && ref.job_url && ref.job_url !== ref.detail_url) {
      const job = await visitDetailPage(ref.job_url, opts, async page => ({
        blocked: await checkBlocked(page), phone: await parseJobPhone(page), url: page.url()
      }), profile.url)
      if (job.blocked) return blockedRaw()
      sourceUrl = job.url
      if (job.phone) {
        detail.main_phone = job.phone
        logger.collect('DEBUG', `saramin: phone from job page name=${ref.name} phone=${job.phone}`)
      }
    }
    logger.collect('DEBUG', `saramin: detail name=${ref.name} phone=${detail.main_phone ?? '-'} addr=${detail.address?.slice(0, 20) ?? '-'} emp=${detail.employee_count ?? '-'}`)
    return makeRaw(ref.name, sourceUrl, detail, now, ref.job_url, sourceKey)
  }
}

function makeRaw(name: string, url: string, detail: CompanyDetail, now: string, jobUrl?: string, sourceKey?: string): RawRecord {
  return {
    source: 'saramin',
    source_url: url,
    source_key: sourceKey,
    job_url: jobUrl,
    company_name: name,
    main_phone: detail.main_phone,
    representative_name: detail.representative_name,
    address: detail.address,
    industry: detail.industry,
    company_type: detail.company_type,
    business_description: detail.business_description,
    recruitment_agency_evidence: detail.recruitment_agency_evidence,
    employee_count: detail.employee_count,
    homepage_url: detail.homepage_url,
    biz_reg_no: detail.biz_reg_no,
    departments: detail.departments,
    collected_at: now
  }
}

// cleanText 미사용 경고 방지
void cleanText
