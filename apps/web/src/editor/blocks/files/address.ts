/** `tp-file:<id>` is how documents point to uploaded files; the browser loads them from the files API. */
export function addressOf(url: string): string {
  const match = /^tp-file:([0-9a-zA-Z-]+)$/.exec(url)
  return match ? `/api/v1/files/${match[1]}` : url
}
