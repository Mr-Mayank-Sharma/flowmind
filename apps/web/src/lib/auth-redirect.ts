export function internalAuthRedirect(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u0020\u007f]/.test(value)) return "/home"
  const url = new URL(value, "https://flowmind.invalid")
  if (url.origin !== "https://flowmind.invalid") return "/home"
  return `${url.pathname}${url.search}${url.hash}`
}
