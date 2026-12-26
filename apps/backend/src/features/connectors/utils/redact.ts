// A connector's error as it may be logged and kept: no token, no email, no URL query.
export function redacted(text: string): string {
  return text
    .replace(/(https?:\/\/)(?:[^\s/@"']*@)?([^\s?#"')\\]*)(?:[?#][^\s"')\\]*)?/gi, '$1$2')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>')
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer <redacted>')
    .replace(/\b(\w*(?:token|secret|password|code)\\?["']?\s*[:=]\s*\\?["']?)[\w.~+/-]{8,}=*/gi, '$1<redacted>')
    .replace(/[\w-]{32,}(?:\.[\w-]+)*/g, '<redacted>');
}
