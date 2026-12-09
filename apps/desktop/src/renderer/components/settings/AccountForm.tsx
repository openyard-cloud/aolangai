import { useEffect, useState } from "react";
import type { Account, Provider } from "@aolangai/core";
import { PROVIDER_OPTIONS, accountFromDraft, draftFromAccount, emptyDraft, oneAccountName, oneAccountOnly, permissionOptions, type AccountDraft, type DraftKey } from "../../forms/account.js";
import { errorText } from "../../view/format.js";
import { PROVIDERS, providerOf } from "../../view/provider.js";
import { api } from "../../state/store.js";

const NONE: ReadonlySet<Provider> = new Set();

/**
 * The model of an API gateway account: a select of the models its gateway lists (the stored one stays selectable even
 * when the gateway no longer lists it), or a text field while the list is not known (no key yet, or the gateway did not answer).
 */
export function GatewayModelField({ value, models, placeholder, onChange }: { value: string; models: string[] | undefined; placeholder: string; onChange(model: string): void }) {
  if (models === undefined) return <input value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />;
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Choose a model</option>
      {value !== "" && !models.includes(value) && <option value={value}>{`${value} (not listed)`}</option>}
      {models.map((m) => <option key={m} value={m}>{m}</option>)}
    </select>
  );
}

/** Add or edit one account. The main process checks again and its message is shown under the form. */
export function AccountForm({ existing, taken = NONE, onDone }: { existing?: Account; /** Providers that already have an account: a provider without a Claude config dir supports only one, so a new account cannot take them. */ taken?: ReadonlySet<Provider>; onDone(saved: boolean): void }) {
  const [draft, setDraft] = useState<AccountDraft>(() => (existing ? draftFromAccount(existing) : emptyDraft()));
  const [errors, setErrors] = useState<Partial<Record<DraftKey, string>>>({});
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  // The models the gateway lists, asked with the saved key; unknown for a new account, with no key, or when the gateway does not answer.
  const [models, setModels] = useState<string[]>();
  useEffect(() => {
    if (!existing || providerOf(existing) !== "gateway") return;
    let current = true;
    api.gatewayModels(existing.id).then((m) => current && setModels(m.length > 0 ? m : undefined), () => undefined);
    return () => {
      current = false;
    };
  }, [existing?.id]);
  const set = <K extends DraftKey>(k: K, v: AccountDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  // Claude's modes and agy's do not overlap, so a new provider starts from the default mode.
  const setProvider = (provider: AccountDraft["provider"]) => setDraft((d) => ({ ...d, provider, permissionMode: "" }));
  const info = PROVIDERS[draft.provider];
  const isTaken = (p: Provider) => !existing && oneAccountOnly(p) && taken.has(p);
  const err = (k: DraftKey) => errors[k] && <span className="field-error">{errors[k]}</span>;

  const submit = async () => {
    const r = accountFromDraft(draft, existing);
    setErrors(r.errors);
    setFailure(undefined);
    if (!r.account) return;
    setBusy(true);
    try {
      await api.saveAccount(r.account);
      onDone(true);
    } catch (e) {
      setFailure(errorText(e));
      setBusy(false);
    }
  };

  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <h3>{existing ? `Edit account ${existing.name}` : "Add account"}</h3>
      <label>Provider
        <select value={draft.provider} disabled={existing !== undefined} onChange={(e) => setProvider(e.target.value as AccountDraft["provider"])}>
          {PROVIDER_OPTIONS.map(([v, label]) => <option key={v} value={v} disabled={isTaken(v)}>{label}</option>)}
        </select>
      </label>
      {PROVIDER_OPTIONS.filter(([v]) => isTaken(v)).map(([v]) => <p key={v} className="hint">Only one {oneAccountName(v)} account is supported</p>)}
      <label>Name<input value={draft.name} onChange={(e) => set("name", e.target.value)} autoFocus />{err("name")}</label>
      {draft.provider === "gateway" ? (
        <>
          <p className="hint">API gateway runs Claude Code against your gateway, with its key in the macOS Keychain. Only one API gateway account is supported, and it takes work only when named.</p>
          <label>Base URL
            <input value={draft.baseUrl} placeholder="https://llm.example.com" onChange={(e) => set("baseUrl", e.target.value)} />{err("baseUrl")}
          </label>
          <label>API key{existing ? " (leave empty to keep the saved key; enter it again if you change the Base URL)" : ""}
            <input type="password" autoComplete="off" value={draft.apiKey} onChange={(e) => set("apiKey", e.target.value)} />{err("apiKey")}
          </label>
        </>
      ) : !info.claudeConfigDir ? (
        <p className="hint">{info.short} works through {info.cli}, which keeps its own login (Log in opens Terminal on {info.cli}). Only one {info.short} account is supported, and it takes work only when named.</p>
      ) : (
      <fieldset>
        <legend>Claude Code config dir</legend>
        <label className="inline"><input type="radio" checked={draft.configChoice === "default"} onChange={() => set("configChoice", "default")} />default (~/.claude)</label>
        {!existing && (
          <label className="inline"><input type="radio" checked={draft.configChoice === "auto"} onChange={() => set("configChoice", "auto")} />let the app create its own folder (auto)</label>
        )}
        <label className="inline"><input type="radio" checked={draft.configChoice === "path"} onChange={() => set("configChoice", "path")} />another path</label>
        {draft.configChoice === "path" && <input value={draft.configPath} placeholder="~/.claude-b" onChange={(e) => set("configPath", e.target.value)} />}
        {err("configChoice")}{err("configPath")}
      </fieldset>
      )}
      {draft.provider === "gateway" ? (
        <label>Model
          <GatewayModelField value={draft.model} models={models} placeholder={info.modelPlaceholder} onChange={(m) => set("model", m)} />{err("model")}
        </label>
      ) : (
      <label>Model (leave empty for the account's default model)
        <input value={draft.model} placeholder={info.modelPlaceholder} onChange={(e) => set("model", e.target.value)} />
      </label>
      )}
      <label>Allowed folders, one per line (leave empty for anywhere)
        <textarea rows={3} value={draft.allowedDirs} placeholder="~/Projects/app" onChange={(e) => set("allowedDirs", e.target.value)} />
      </label>
      {info.reserve && (
        <label>Reserve (%): at this used percentage or above, the account stops taking new runs
          <input inputMode="numeric" value={draft.reservePct} onChange={(e) => set("reservePct", e.target.value)} />{err("reservePct")}
        </label>
      )}
      {info.modes !== null && (
        <label>Worker permission mode
          <select value={draft.permissionMode} onChange={(e) => set("permissionMode", e.target.value)}>
            {permissionOptions(draft.permissionMode, draft.provider).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
        </label>
      )}
      {existing ? (
        <label className="inline">
          <input type="checkbox" role="switch" checked={draft.accepting} onChange={(e) => set("accepting", e.target.checked)} />
          Accepting work (off = Watch only)
        </label>
      ) : (
        <p className="hint">A new account starts with "Accepting work" off (Watch only). Turn the switch on in its lane after logging in.</p>
      )}
      {failure && <p className="field-error">{failure}</p>}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy}>Save</button>
        <button type="button" onClick={() => onDone(false)}>Cancel</button>
      </div>
    </form>
  );
}
