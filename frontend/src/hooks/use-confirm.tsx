import { useCallback, useRef, useState, type ReactNode } from "react";
import { ConfirmDialog, type ConfirmDialogProps } from "@/components/ui/confirm-dialog";

export type ConfirmOptions = Omit<ConfirmDialogProps, "open" | "onOpenChange" | "onConfirm">;

/** Shown on delete confirms when the caller does not supply a description. */
export const DEFAULT_DELETE_DESCRIPTION =
  "This action cannot be undone. The selected item will be permanently removed.";

function looksLikeDelete(opts: ConfirmOptions): boolean {
  const label = (opts.confirmLabel ?? "").toLowerCase();
  const title = (opts.title ?? "").toLowerCase();
  if (label.includes("delete") || label.includes("remove")) return true;
  if (title.startsWith("delete") || title.startsWith("remove") || title.includes(" delete ")) {
    return true;
  }
  return false;
}

function withFriendlyDefaults(opts: ConfirmOptions): ConfirmOptions {
  if (opts.description) return opts;
  if (!looksLikeDelete(opts)) return opts;
  return {
    ...opts,
    confirmLabel: opts.confirmLabel ?? "Delete",
    description: DEFAULT_DELETE_DESCRIPTION,
  };
}

/**
 * Promise-based confirm popup (replaces window.confirm).
 *
 * Delete confirms automatically get a user-friendly warning when `description`
 * is omitted:
 *   if (await confirm({ title: "Delete item?", confirmLabel: "Delete" })) { ... }
 */
export function useConfirm() {
  const [options, setOptions] = useState<ConfirmOptions | null>(null);
  const resolverRef = useRef<((value: boolean) => void) | null>(null);

  const settle = useCallback((value: boolean) => {
    resolverRef.current?.(value);
    resolverRef.current = null;
    setOptions(null);
  }, []);

  const confirm = useCallback((opts: ConfirmOptions) => {
    return new Promise<boolean>((resolve) => {
      // If a previous confirm is still open, resolve it as cancelled.
      resolverRef.current?.(false);
      resolverRef.current = resolve;
      setOptions(withFriendlyDefaults(opts));
    });
  }, []);

  const dialog: ReactNode = (
    <ConfirmDialog
      open={!!options}
      onOpenChange={(open) => {
        if (!open) settle(false);
      }}
      title={options?.title ?? ""}
      description={options?.description}
      confirmLabel={options?.confirmLabel}
      cancelLabel={options?.cancelLabel}
      variant={options?.variant}
      onConfirm={() => settle(true)}
    />
  );

  return { confirm, dialog };
}
