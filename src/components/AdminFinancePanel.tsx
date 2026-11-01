import { useCallback, useEffect, useState } from 'react';
import { Loader2, Pencil, Plus, Save, X } from 'lucide-react';
import { bilingual, useLanguage } from '../lib/language';
import { supabase } from '../lib/supabase';

type FinanceEntry = {
  id: string;
  kind: 'revenue' | 'expense';
  amount: number;
  currency: 'EGP';
  entry_date: string;
  category: string;
  description: string;
  appointment_id: string | null;
  created_at: string;
  updated_at: string;
};

type Draft = {
  kind: FinanceEntry['kind'];
  amount: string;
  entry_date: string;
  category: string;
  description: string;
  appointment_id: string;
};

const cairoDate = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());

const newDraft = (): Draft => ({
  kind: 'revenue', amount: '', entry_date: cairoDate(), category: '', description: '', appointment_id: '',
});

export default function AdminFinancePanel() {
  const { language } = useLanguage();
  const [entries, setEntries] = useState<FinanceEntry[]>([]);
  const [draft, setDraft] = useState<Draft>(newDraft);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadEntries = useCallback(async () => {
    if (!supabase) {
      setError(bilingual(language, 'قاعدة البيانات غير متاحة.', 'Database is unavailable.'));
      setLoading(false);
      return;
    }
    setLoading(true);
    const { data, error: queryError } = await supabase
      .from('clinic_finance_entries')
      .select('id, kind, amount, currency, entry_date, category, description, appointment_id, created_at, updated_at')
      .order('entry_date', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(250);
    if (queryError) {
      setError(bilingual(language, 'تعذر تحميل السجل المالي.', 'Could not load the financial ledger.'));
      setEntries([]);
    } else {
      setEntries((data ?? []) as FinanceEntry[]);
      setError(null);
    }
    setLoading(false);
  }, [language]);

  useEffect(() => { void loadEntries(); }, [loadEntries]);

  const reset = () => {
    setDraft(newDraft());
    setEditingId(null);
    setError(null);
    setNotice(null);
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setNotice(null);
    const amount = Number(draft.amount);
    if (!Number.isFinite(amount) || amount <= 0 || !draft.entry_date || !draft.category.trim()) {
      setError(bilingual(language, 'أدخل مبلغًا موجبًا وتاريخًا وفئة.', 'Enter a positive amount, date, and category.'));
      return;
    }
    if (draft.kind === 'expense' && draft.appointment_id.trim()) {
      setError(bilingual(language, 'يمكن ربط الإيراد بموعد فقط.', 'Only revenue can be linked to an appointment.'));
      return;
    }
    if (!supabase) return;
    setSaving(true);
    const values = {
      kind: draft.kind,
      amount,
      currency: 'EGP',
      entry_date: draft.entry_date,
      category: draft.category.trim(),
      description: draft.description.trim(),
      appointment_id: draft.kind === 'revenue' && draft.appointment_id.trim() ? draft.appointment_id.trim() : null,
    };
    const result = editingId
      ? await supabase.from('clinic_finance_entries').update(values).eq('id', editingId)
      : await supabase.from('clinic_finance_entries').insert(values);
    setSaving(false);
    if (result.error) {
      setError(bilingual(language, 'تعذر حفظ السجل. تحقق من صلاحية المدير والبيانات.', 'Could not save the entry. Check administrator access and the values.'));
      return;
    }
    setNotice(editingId
      ? bilingual(language, 'تم تصحيح السجل المالي.', 'Financial entry corrected.')
      : bilingual(language, 'تمت إضافة السجل المالي.', 'Financial entry added.'));
    setDraft(newDraft());
    setEditingId(null);
    await loadEntries();
  };

  const edit = (entry: FinanceEntry) => {
    setEditingId(entry.id);
    setDraft({
      kind: entry.kind,
      amount: String(entry.amount),
      entry_date: entry.entry_date,
      category: entry.category,
      description: entry.description,
      appointment_id: entry.appointment_id ?? '',
    });
    setError(null);
    setNotice(null);
  };

  return (
    <div className="card p-6 space-y-6 animate-fade-in" data-testid="admin-finance-panel">
      <div>
        <h4 className="font-bold text-neutral-900">{bilingual(language, 'الإيرادات والمصروفات', 'Revenue & Expenses')}</h4>
        <p className="mt-1 text-xs text-neutral-500">{bilingual(language, 'سجل مبالغ تم تحصيلها أو دفعها فعليًا. لا تُستنتج الإيرادات من الحجوزات. العملة جنيه مصري والتاريخ بتوقيت القاهرة.', 'Record amounts actually collected or paid. Revenue is never inferred from appointments. Currency is EGP and business dates use Cairo time.')}</p>
      </div>

      <form onSubmit={save} className="grid gap-3 rounded-xl border border-neutral-200 p-4 sm:grid-cols-2" data-testid="finance-entry-form">
        <label className="text-xs font-medium text-neutral-700">{bilingual(language, 'النوع', 'Type')}
          <select className="input-field mt-1 text-sm" value={draft.kind} onChange={(event) => setDraft((prev) => ({ ...prev, kind: event.target.value as Draft['kind'], appointment_id: '' }))}>
            <option value="revenue">{bilingual(language, 'إيراد محصّل', 'Collected revenue')}</option>
            <option value="expense">{bilingual(language, 'مصروف مدفوع', 'Paid expense')}</option>
          </select>
        </label>
        <label className="text-xs font-medium text-neutral-700">{bilingual(language, 'المبلغ (ج.م)', 'Amount (EGP)')}
          <input className="input-field mt-1 text-sm" type="number" min="0.01" step="0.01" required value={draft.amount} onChange={(event) => setDraft((prev) => ({ ...prev, amount: event.target.value }))} />
        </label>
        <label className="text-xs font-medium text-neutral-700">{bilingual(language, 'التاريخ (القاهرة)', 'Date (Cairo)')}
          <input className="input-field mt-1 text-sm" type="date" required value={draft.entry_date} onChange={(event) => setDraft((prev) => ({ ...prev, entry_date: event.target.value }))} />
        </label>
        <label className="text-xs font-medium text-neutral-700">{bilingual(language, 'الفئة', 'Category')}
          <input className="input-field mt-1 text-sm" maxLength={80} required value={draft.category} onChange={(event) => setDraft((prev) => ({ ...prev, category: event.target.value }))} placeholder={bilingual(language, 'مثال: كشف أو مستلزمات', 'e.g. consultation or supplies')} />
        </label>
        {draft.kind === 'revenue' && <label className="text-xs font-medium text-neutral-700 sm:col-span-2">{bilingual(language, 'معرّف الموعد (اختياري)', 'Appointment UUID (optional)')}
          <input className="input-field mt-1 text-sm" value={draft.appointment_id} onChange={(event) => setDraft((prev) => ({ ...prev, appointment_id: event.target.value }))} />
        </label>}
        <label className="text-xs font-medium text-neutral-700 sm:col-span-2">{bilingual(language, 'وصف مختصر', 'Brief description')}
          <textarea className="input-field mt-1 text-sm" maxLength={500} rows={2} value={draft.description} onChange={(event) => setDraft((prev) => ({ ...prev, description: event.target.value }))} />
        </label>
        {error && <p role="alert" className="sm:col-span-2 rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
        {notice && <p role="status" className="sm:col-span-2 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-700">{notice}</p>}
        <div className="sm:col-span-2 flex flex-wrap gap-2">
          <button className="btn-primary text-sm" disabled={saving}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : editingId ? <Save className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
            {editingId ? bilingual(language, 'حفظ التصحيح', 'Save correction') : bilingual(language, 'إضافة سجل', 'Add entry')}
          </button>
          {editingId && <button type="button" className="btn-outline text-sm" onClick={reset}><X className="h-4 w-4" />{bilingual(language, 'إلغاء التعديل', 'Cancel edit')}</button>}
        </div>
      </form>

      <div className="overflow-x-auto rounded-xl border border-neutral-200">
        <table className="w-full text-left rtl:text-right text-xs">
          <thead className="bg-neutral-50 text-neutral-600"><tr>
            <th className="p-3">{bilingual(language, 'التاريخ', 'Date')}</th><th className="p-3">{bilingual(language, 'النوع', 'Type')}</th><th className="p-3">{bilingual(language, 'المبلغ', 'Amount')}</th><th className="p-3">{bilingual(language, 'الفئة والوصف', 'Category & description')}</th><th className="p-3">{bilingual(language, 'الإجراء', 'Action')}</th>
          </tr></thead>
          <tbody>
            {loading ? <tr><td colSpan={5} className="p-6 text-center text-neutral-500"><Loader2 className="mx-auto h-5 w-5 animate-spin" /></td></tr>
              : entries.length === 0 ? <tr><td colSpan={5} className="p-6 text-center text-neutral-500">{bilingual(language, 'لا توجد سجلات مالية بعد.', 'No financial entries yet.')}</td></tr>
                : entries.map((entry) => <tr key={entry.id} className="border-t border-neutral-100" data-testid="finance-entry-row">
                  <td className="p-3 whitespace-nowrap">{entry.entry_date}</td>
                  <td className="p-3">{entry.kind === 'revenue' ? bilingual(language, 'إيراد', 'Revenue') : bilingual(language, 'مصروف', 'Expense')}</td>
                  <td className="p-3 whitespace-nowrap">{Number(entry.amount).toFixed(2)} {bilingual(language, 'ج.م', 'EGP')}</td>
                  <td className="p-3"><strong>{entry.category}</strong>{entry.description && <span className="block text-neutral-500">{entry.description}</span>}</td>
                  <td className="p-3"><button type="button" onClick={() => edit(entry)} className="btn-outline px-2 py-1 text-xs"><Pencil className="h-3 w-3" />{bilingual(language, 'تصحيح', 'Correct')}</button></td>
                </tr>)}
          </tbody>
        </table>
      </div>
      <p className="text-[11px] text-neutral-500">{bilingual(language, 'تُسجّل قاعدة البيانات منشئ السجل وآخر من صححه تلقائيًا. التعديلات لا تغيّر سجل الموعد.', 'The database records who created and last corrected each entry. Corrections never change appointment history.')}</p>
    </div>
  );
}
