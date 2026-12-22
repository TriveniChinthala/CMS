import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";

// CMS-87: shared confirm step for disabling a document -- deliberately not a
// native window.confirm(); the app uses its own dialog primitive everywhere
// else. Re-enabling stays a single click (safe, reversible), so this is only
// ever shown for the disable direction.
interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  documentNumber: string;
  onConfirm: () => void;
}

export function DisableDocumentConfirm({ open, onOpenChange, documentNumber, onConfirm }: Props) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Disable {documentNumber}?</AlertDialogTitle>
          <AlertDialogDescription>
            It will be hidden from every user except tenant admins. You can re-enable it at any time.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm} className="bg-rose-600 text-white hover:bg-rose-700">
            Disable Document
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
