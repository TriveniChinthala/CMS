import { FormEvent, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ChevronLeft, KeyRound, Loader2, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";
import { fetchTenant } from "@/lib/platform";

interface Config { has_api_key: boolean; enabled: boolean; model: string | null; complete: boolean; updated_at: string | null; }
function Toggle({ checked, onChange }: { checked: boolean; onChange: () => void }) {
  return <button type="button" role="switch" aria-checked={checked} onClick={onChange}
    className={`relative inline-flex h-6 w-11 rounded-full border-2 border-transparent ${checked ? "bg-primary" : "bg-muted"}`}>
    <span className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${checked ? "translate-x-5" : "translate-x-0"}`} />
  </button>;
}

export default function PlatformAnthropicPage() {
  const tenantId = Number(useParams().tenantId);
  const base = `/api/platform/tenants/${tenantId}/anthropic`;
  const [tenantName, setTenantName] = useState("Tenant");
  const [unlocked, setUnlocked] = useState(false); const [password, setPassword] = useState("");
  const [hasKey, setHasKey] = useState(false); const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState(""); const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false); const [message, setMessage] = useState<string | null>(null);
  const load = async () => {
    try { const d = await apiFetch<Config>(base); setHasKey(d.has_api_key); setEnabled(d.enabled); setModel(d.model || ""); setUnlocked(true); }
    catch (e) { if ((e as { code?: string }).code === "password_required") setUnlocked(false); else setMessage((e as Error).message); }
  };
  useEffect(() => { if (Number.isInteger(tenantId) && tenantId > 0) { void load(); fetchTenant(tenantId).then(x => setTenantName(x.tenant.display_name || x.tenant.name)).catch(() => undefined); } }, [tenantId]);
  const unlock = async (e: FormEvent) => { e.preventDefault(); setBusy(true); setMessage(null); try { await apiFetch("/api/platform/email-config/unlock", { method: "POST", body: JSON.stringify({ password }) }); await load(); setPassword(""); } catch (x) { setMessage("Could not verify password."); } finally { setBusy(false); } };
  const save = async () => { setBusy(true); setMessage(null); try { const d = await apiFetch<Config>(base, { method: "PUT", body: JSON.stringify({ api_key: apiKey, model, enabled }) }); setHasKey(d.has_api_key); setEnabled(d.enabled); setApiKey(""); setMessage("Anthropic configuration saved."); } catch (e) { setMessage((e as Error).message || "Could not save configuration."); } finally { setBusy(false); } };
  const test = async () => { setBusy(true); setMessage(null); try { await apiFetch(`${base}/test`, { method: "POST", body: JSON.stringify({ api_key: apiKey }) }); setMessage("Connection successful."); } catch (e) { setMessage((e as Error).message || "Connection failed. Check the API key and try again."); } finally { setBusy(false); } };
  return <div className="max-w-3xl mx-auto px-8 py-8 space-y-6">
    <div><Button asChild variant="ghost" size="sm" className="mb-3 -ml-3"><Link to={`/platform-admin/integrations?tenantId=${tenantId}`}><ChevronLeft className="h-4 w-4" /> Integrations</Link></Button><h1 className="text-xl font-semibold flex gap-2 items-center"><KeyRound className="h-5 w-5 text-primary" /> Anthropic AI</h1><p className="text-sm text-muted-foreground mt-1">Per-tenant API key for {tenantName}. The key is encrypted and never shown again.</p></div>
    {!unlocked ? <Card className="p-6 max-w-md"><div className="flex gap-2 items-center mb-3"><Lock className="h-4 w-4" /><h2 className="font-medium">Unlock configuration</h2></div><form onSubmit={unlock} className="space-y-3"><Input type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="Your Super Admin password" autoFocus /><Button type="submit" disabled={busy || !password.trim()}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Unlock"}</Button></form>{message && <p className="text-sm text-destructive mt-3">{message}</p>}</Card> : <Card className="p-6 space-y-5">
      <div className="space-y-2"><Label htmlFor="anthropic-key">Anthropic API key</Label><Input id="anthropic-key" type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder={hasKey ? "Stored — enter a new key to rotate it" : "sk-ant-..."} /><p className="text-xs text-muted-foreground">Leave blank to retain the stored key.</p></div>
      <div className="space-y-2"><Label htmlFor="anthropic-model">Model (optional)</Label><Input id="anthropic-model" value={model} onChange={e => setModel(e.target.value)} placeholder="Uses the platform default when empty" /></div>
      <div className="flex items-center justify-between rounded-md border p-3"><div><p className="text-sm font-medium">Enable AI for this tenant</p><p className="text-xs text-muted-foreground">Requires a saved API key.</p></div><Toggle checked={enabled} onChange={() => setEnabled(!enabled)} /></div>
      {message && <p className="text-sm text-muted-foreground">{message}</p>}<div className="flex gap-2"><Button onClick={() => void save()} disabled={busy}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save"}</Button><Button variant="outline" onClick={() => void test()} disabled={busy}>Test connection</Button></div>
    </Card>}
  </div>;
}
