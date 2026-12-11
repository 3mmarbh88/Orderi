import { useCallback, useEffect, useState } from 'react';
import { ORDERI_SERVER_URL, getAuthToken } from '../utils/authManager';

type MuseApproval = {
  id: string;
  request_type: string;
  order_id: string;
  payload: {
    renderedText?: string;
    recipient?: string;
    destination?: string;
    type?: string;
  };
  expires_at: string;
};

export function MuseConnectorPanel({ enabled }: { enabled: boolean }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [oneTimeToken, setOneTimeToken] = useState('');
  const [approvals, setApprovals] = useState<MuseApproval[]>([]);

  const request = useCallback(async (path: string, method = 'GET') => {
    const sessionToken = getAuthToken();
    if (!sessionToken) throw new Error('يرجى تسجيل الدخول إلى Orderi أولاً.');
    const response = await fetch(`${ORDERI_SERVER_URL}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionToken}`,
      },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error || `تعذر إكمال الطلب (${response.status})`);
    return data;
  }, []);

  const loadApprovals = useCallback(async () => {
    if (!enabled) return;
    setLoading(true);
    setError('');
    try {
      const data = await request('/api/muse/v1/approvals/pending');
      setApprovals(Array.isArray(data.approvals) ? data.approvals : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تحميل الموافقات');
    } finally {
      setLoading(false);
    }
  }, [enabled, request]);

  useEffect(() => {
    void loadApprovals();
  }, [loadApprovals]);

  const createToken = async () => {
    setLoading(true);
    setError('');
    setNotice('');
    try {
      const data = await request('/api/muse/v1/connect', 'POST');
      setOneTimeToken(String(data.token || ''));
      setNotice('تم إنشاء رمز اتصال لمرة واحدة. انسخه واحفظه في إعدادات Custom Connector في Muse.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر إنشاء الاتصال');
    } finally {
      setLoading(false);
    }
  };

  const revokeTokens = async () => {
    if (!window.confirm('هل تريد إلغاء جميع رموز اتصال Muse لهذا الحساب؟')) return;
    setLoading(true);
    setError('');
    try {
      await request('/api/muse/v1/connect/revoke', 'POST');
      setOneTimeToken('');
      setNotice('تم طلب إلغاء رموز Muse النشطة لهذا الحساب.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر إلغاء الاتصال');
    } finally {
      setLoading(false);
    }
  };

  const decide = async (id: string, action: 'confirm' | 'reject') => {
    setLoading(true);
    setError('');
    try {
      await request(`/api/muse/v1/approvals/${encodeURIComponent(id)}/${action}`, 'POST');
      setNotice(action === 'confirm'
        ? 'سُجلت موافقتك. لم يُرسل واتساب ولم يتغير الطلب؛ تنفيذ الإجراءات سيُفعّل بعد اكتمال ربط Bridge.'
        : 'تم رفض طلب Muse.');
      await loadApprovals();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تحديث الموافقة');
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="rounded-2xl border border-indigo-200 bg-white p-4 sm:p-5 space-y-4 text-right" dir="rtl">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-black text-slate-900">ربط Meta Muse مع Orderi</h3>
          <p className="text-xs text-slate-500 mt-1">قراءة مقيدة للحساب، وقائمة موافقات بشرية داخل Orderi.</p>
        </div>
        <span className="text-[10px] font-bold rounded-full bg-amber-50 text-amber-800 border border-amber-200 px-2 py-1">مرحلة تجريبية</span>
      </div>

      {!enabled ? (
        <p className="text-xs text-slate-600">سجّل الدخول إلى حساب Orderi لإدارة اتصال Muse.</p>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={loading} onClick={() => void createToken()}
              className="px-3 py-2 rounded-xl bg-indigo-600 text-white text-xs font-bold disabled:opacity-50">
              إنشاء رمز اتصال Muse
            </button>
            <button type="button" disabled={loading} onClick={() => void loadApprovals()}
              className="px-3 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold disabled:opacity-50">
              تحديث الموافقات
            </button>
            <button type="button" disabled={loading} onClick={() => void revokeTokens()}
              className="px-3 py-2 rounded-xl bg-rose-50 text-rose-700 border border-rose-200 text-xs font-bold disabled:opacity-50">
              إلغاء اتصال Muse
            </button>
          </div>

          {oneTimeToken && (
            <div className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-3 space-y-2">
              <p className="text-xs font-bold text-indigo-950">رمز الاتصال — يظهر الآن فقط</p>
              <textarea readOnly rows={2} value={oneTimeToken} className="w-full rounded-lg border border-indigo-200 bg-white p-2 text-xs font-mono text-left" dir="ltr" />
              <button type="button" onClick={() => void navigator.clipboard?.writeText(oneTimeToken)}
                className="px-3 py-2 rounded-lg bg-indigo-700 text-white text-xs font-bold">نسخ الرمز</button>
              <p className="text-[10px] text-indigo-900">لا ترسل هذا الرمز لأي شخص. يمكن إلغاؤه من الزر أعلاه.</p>
            </div>
          )}

          {notice && <p className="text-xs text-emerald-700">{notice}</p>}
          {error && <p className="text-xs text-rose-700">{error}</p>}

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-black text-slate-800">طلبات تنتظر موافقتك ({approvals.length})</h4>
              {loading && <span className="text-[10px] text-slate-400">جارٍ التحديث...</span>}
            </div>
            {approvals.length === 0 ? (
              <p className="rounded-xl bg-slate-50 p-3 text-xs text-slate-500">لا توجد طلبات موافقة معلقة.</p>
            ) : approvals.map((approval) => (
              <article key={approval.id} className="rounded-xl border border-slate-200 p-3 space-y-2">
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="text-xs font-black text-slate-900">{approval.request_type} · الطلب {approval.order_id}</span>
                  <span className="text-[10px] text-slate-500">ينتهي {new Date(approval.expires_at).toLocaleTimeString('ar-BH')}</span>
                </div>
                {approval.payload?.recipient && <p className="text-xs text-slate-700">المستلم: <b dir="ltr">{approval.payload.recipient}</b></p>}
                {approval.payload?.renderedText && (
                  <div className="rounded-lg bg-slate-50 border border-slate-200 p-3 text-sm whitespace-pre-wrap break-words">{approval.payload.renderedText}</div>
                )}
                <div className="flex gap-2">
                  <button type="button" disabled={loading} onClick={() => void decide(approval.id, 'confirm')}
                    className="px-3 py-2 rounded-lg bg-emerald-600 text-white text-xs font-bold disabled:opacity-50">أوافق على هذا الطلب</button>
                  <button type="button" disabled={loading} onClick={() => void decide(approval.id, 'reject')}
                    className="px-3 py-2 rounded-lg bg-rose-50 text-rose-700 border border-rose-200 text-xs font-bold disabled:opacity-50">رفض</button>
                </div>
              </article>
            ))}
          </div>
          <p className="text-[10px] leading-relaxed text-slate-500">تنبيه: الموافقة في هذه النسخة تسجل قرارك فقط. لا يتم إرسال رسالة أو تعديل طلب حتى يكتمل محرك التنفيذ الآمن وربط WhatsApp Bridge.</p>
        </>
      )}
    </section>
  );
}
