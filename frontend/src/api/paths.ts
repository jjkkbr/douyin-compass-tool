export const appBaseUrl = import.meta.env.BASE_URL;

export function resolveUploadUrl(path: string): string {
  if (!path.startsWith('/uploads/')) return path;
  return `${appBaseUrl.replace(/\/$/, '')}${path}`;
}
