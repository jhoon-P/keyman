/**
 * 사람인 기업 프로필 URL에서 고유 기업 식별자(csn)를 디코딩해 표준 키로 만든다.
 * base64 패딩(`==` vs `%3D%3D`) 차이로 인한 매칭 실패를 막기 위해 URLSearchParams로 디코딩한다.
 */
export function extractSaraminSourceKey(url: string | undefined | null): string | undefined {
  if (!url) return undefined
  try {
    const csn = new URL(url, 'https://www.saramin.co.kr').searchParams.get('csn')?.trim()
    return csn ? `saramin:${csn}` : undefined
  } catch {
    return undefined
  }
}
