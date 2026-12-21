/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** 演示应用位于其他主机时使用的 origin，默认沿用广场的访问主机。 */
  readonly VITE_DEMO_APP_HOST?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
