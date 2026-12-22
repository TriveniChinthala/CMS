import { memo, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ShowInEmail, type CrmTemplateField } from "../crm-metadata-form";
import { keyFromLabel, RESERVED_FIELD_KEYS } from "./field-key";

export const AddFieldDialog = memo(function AddFieldDialog({
  kind, existing, onClose, onAdd,
}: { kind: null | "text" | "picklist"; existing: string[]; onClose: () => void; onAdd: (f: CrmTemplateField) => void }) {
  const [label, setLabel] = useState("");
  const [required, setRequired] = useState(true);
  const [maxLength, setMaxLength] = useState(200);
  const [optionsText, setOptionsText] = useState("");
  const [emit, setEmit] = useState<"value" | "label">("value");
  useEffect(() => {
    if (kind) { setLabel(""); setRequired(true); setMaxLength(200); setOptionsText(""); setEmit("value"); }
  }, [kind]);

  let key = keyFromLabel(label || "field");
  for (let i = 2; existing.includes(key) || RESERVED_FIELD_KEYS.has(key); i++) key = `${keyFromLabel(label || "field")}${i}`;
  const options = optionsText.split("\n").map((l) => {
    const [value, ...rest] = l.split("|");
    return { value: value.trim(), label: rest.join("|").trim() };
  }).filter((o) => o.value);
  const labelsClash = emit === "label" && new Set(options.map((o) => o.label || o.value)).size !== options.length;
  const valid = label.trim() && (kind === "text" || (options.length >= 2 && !labelsClash));

  return (
    <Dialog open={!!kind} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="w-[calc(100vw-1rem)] sm:max-w-md p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{kind === "picklist" ? "Add a picklist" : "Add a text input"}</DialogTitle>
          <DialogDescription>The rep fills this in on the iPad. It is placed at the cursor in the body.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="nf-label">Label the rep sees</Label>
            <Input id="nf-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={100} autoFocus placeholder={kind === "picklist" ? "e.g. Product" : "e.g. Personal note"} data-testid="input-field-label" />
            {label.trim() && <p className="text-[11px] text-muted-foreground">Placed as <span className="font-mono">{`{{${key}}}`}</span></p>}
          </div>
          {kind === "picklist" ? (
            <div className="space-y-1.5">
              <Label htmlFor="nf-options">Options, one per line</Label>
              <textarea id="nf-options" rows={5} value={optionsText} onChange={(e) => setOptionsText(e.target.value)} className="w-full rounded-md border bg-background px-3 py-2 text-sm" placeholder={"Glaritus 100 | Glaritus 100 IU\nGlaritus 300"} data-testid="input-field-options" />
              <p className="text-[11px] text-muted-foreground">Use “value | label” to show a different label. At least two options.</p>
              <ShowInEmail id="nf-emit" value={emit} onChange={setEmit} />
              {labelsClash && <p className="text-[11px] text-destructive">Two options have the same label; the email would show them the same.</p>}
            </div>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor="nf-max">Maximum length</Label>
              <Input id="nf-max" type="number" min={1} max={2000} value={maxLength} onChange={(e) => setMaxLength(Number(e.target.value) || 200)} />
            </div>
          )}
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={required} onChange={(e) => setRequired(e.target.checked)} /> The rep must fill this in</label>
        </div>
        <DialogFooter className="flex-col-reverse gap-2 sm:flex-row">
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button
            disabled={!valid}
            data-testid="button-add-field"
            className="bg-indigo-600 hover:bg-indigo-700 text-white"
            onClick={() =>
              onAdd(
                kind === "picklist"
                  ? { key, type: "picklist", label: label.trim(), required, defaultValue: "", maxLength: 200, options, emit }
                  : { key, type: "text", label: label.trim(), required, defaultValue: "", maxLength, options: [] },
              )
            }
          >
            Add field
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
});
