// 同机部署沿用门户的访问主机；本地开发和独立部署可以分别覆盖。
function serviceUrl(configuredUrl, port, localPort) {
  if (configuredUrl) return configuredUrl
  if (import.meta.env?.DEV || !globalThis.location) return `http://127.0.0.1:${localPort}/`
  const url = new URL(globalThis.location.origin)
  url.port = String(port)
  return url.href
}

export const agentSquareUrl = serviceUrl(import.meta.env?.VITE_AGENT_SQUARE_URL, 18016, 5173)
export const agentPipelineUrl = serviceUrl(import.meta.env?.VITE_AGENT_PIPELINE_URL, 18002, 18002)
