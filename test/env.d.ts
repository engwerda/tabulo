declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[]
  }
}

/** A SQL file's text, as Vite's `?raw` import gives it. */
declare module "*.sql?raw" {
  const text: string
  export default text
}
