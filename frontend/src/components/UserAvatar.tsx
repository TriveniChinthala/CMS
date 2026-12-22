// Step 22 (profile page): reusable per-user avatar.
//
// Renders the uploaded avatar from /api/users/:id/avatar, with a hard
// SVG-initials fallback on the natural 404 (or any decode error) so
// the surface never has a broken-image gap. The fallback colour is
// deterministic by user_id (userId % palette.length) - same user always
// gets the same chip across every surface (sidebar, history, tasks,
// admin lists, etc.).
//
// The `avatarPath` prop participates only as a cache-buster: the
// backend's serve route Cache-Controls for 1h, so without it a fresh
// upload wouldn't be visible until the cache expired.

import { useState } from "react";
import { cn } from "@/lib/utils";

// 8 muted hues - picked for legible white text. Kept in sync with the
// server-side AVATAR_PALETTE constant (cosmetic only - the actual
// rendering is client-side).
const PALETTE = [
  "bg-slate-500",
  "bg-rose-500",
  "bg-amber-600",
  "bg-emerald-600",
  "bg-sky-600",
  "bg-indigo-600",
  "bg-violet-600",
  "bg-fuchsia-600",
] as const;

function initialsFromName(name: string | null | undefined): string {
  if (!name) return "?";
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
}

export interface UserAvatarProps {
  userId: number | null | undefined;
  name?: string | null;
  avatarPath?: string | null;
  size?: number;
  className?: string;
}

export function UserAvatar({
  userId,
  name,
  avatarPath,
  size = 32,
  className,
}: UserAvatarProps) {
  const [failed, setFailed] = useState(false);
  const initials = initialsFromName(name);
  const colorClass = PALETTE[(userId ?? 0) % PALETTE.length] ?? PALETTE[0]!;
  const dim = { width: size, height: size, fontSize: Math.max(10, Math.floor(size * 0.4)) };
  const url =
    userId && avatarPath && !failed
      ? `/api/users/${userId}/avatar?v=${encodeURIComponent(avatarPath)}`
      : null;

  return (
    <div
      className={cn(
        "inline-flex items-center justify-center rounded-full text-white font-semibold flex-shrink-0 select-none overflow-hidden",
        !url && colorClass,
        className,
      )}
      style={dim}
      title={name ?? undefined}
      data-testid={`avatar-${userId ?? "anon"}`}
    >
      {url ? (
        <img
          src={url}
          alt={name ?? ""}
          width={size}
          height={size}
          className="h-full w-full object-cover"
          onError={() => setFailed(true)}
        />
      ) : (
        <span>{initials}</span>
      )}
    </div>
  );
}

export default UserAvatar;
