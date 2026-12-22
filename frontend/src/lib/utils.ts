import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function formatAuditTimestamp(value: string): string {
  const date = new Date(value.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/, "$1T$2Z"))
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(undefined, { timeZone: "UTC", timeZoneName: "short" })
}
