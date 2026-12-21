// 同机部署沿用流水线的访问主机，跨主机时用明确配置覆盖。
export function serviceUrl(port, override) {
  if (override) return override
  const url = new URL(globalThis.location?.origin || 'http://127.0.0.1')
  url.port = String(port)
  return url.href
}
