import { useEffect, useState } from 'react';

const API_BASE = import.meta.env.VITE_API_BASE_URL || 'http://localhost:8000';
type LaunchPreview = { revision: number; resolution: string; aspect_ratio: string; prompt: string; files: string[];
  canvas?: { width: number; height: number } };
type Run = {
  state: 'SUBMITTING' | 'RUNNING' | 'SUBMISSION_UNKNOWN' | 'FAILED' | 'QC_FAIL' | 'COMPLETE';
  task_id?: string;
  message?: string;
  restored_pixels?: number;
};
type ProviderState = { ready?: boolean; reason?: string; preview?: LaunchPreview; run?: Run };
type Props = { jobId: string; revision: number; onUpdated: () => void };

const statusLabels: Record<Run['state'], string> = {
  SUBMITTING: 'Отправляем запрос',
  RUNNING: 'Результат ожидается',
  SUBMISSION_UNKNOWN: 'Не удалось подтвердить запуск. Проверьте историю заданий в Magnific.',
  FAILED: 'Задание Magnific завершилось ошибкой',
  QC_FAIL: 'Результат требует проверки',
  COMPLETE: 'FINAL прошёл QC и сохранён в «Версии результата»',
};

export default function JobMagnific({ jobId, revision, onUpdated }: Props) {
  const [state, setState] = useState<ProviderState | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const url = `${API_BASE}/api/jobs/${encodeURIComponent(jobId)}/magnific`;
  useEffect(() => {
    const request = new AbortController();
    setConfirmed(false);
    fetch(url, { signal: request.signal }).then(async response => {
      if (!response.ok) throw new Error('Не удалось получить состояние Magnific');
      const current: ProviderState = await response.json();
      if (!request.signal.aborted) setState(current);
    }).catch(err => {
      if (!request.signal.aborted) setError(err.message);
    });
    return () => request.abort();
  }, [url, revision]);

  async function act(check: boolean) {
    if (busy || (!check && (!confirmed || !state?.ready || state.preview?.revision !== revision))) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(url + (check ? '/check' : ''), {
        method: 'POST',
        headers: check ? undefined : { 'Content-Type': 'application/json' },
        body: check ? undefined : JSON.stringify({ confirmed: true, revision }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Ошибка запроса Magnific');
      setState(data);
      setConfirmed(false);
      if (!check || data.run?.state !== 'RUNNING') onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка запроса Magnific');
      onUpdated();
    } finally {
      setBusy(false);
    }
  }

  return <section className="jm-section" aria-labelledby="magnific-job-heading">
    <h3 id="magnific-job-heading">Magnific / Nano Banana Pro Flash</h3>
    {error && <div role="alert" className="jm-error">{error}</div>}
    {busy && <p role="status">Запрос к Magnific…</p>}
    {state?.run ? <>
      <p role="status">{statusLabels[state.run.state]}</p>
      {state.run.message && <p>{state.run.message}</p>}
      {state.run.task_id && <p className="jm-muted">Задание Magnific {state.run.task_id}</p>}
      {state.run.state === 'RUNNING' && <button className="jm-action" type="button" disabled={busy} onClick={() => void act(true)}>Проверить статус Magnific</button>}
    </> : <>
      {state?.reason && <p>{state.reason}</p>}
      {state?.preview && <>
        <p>Параметры запроса · {state.preview.aspect_ratio} · {state.preview.resolution}</p>
        {state.preview.canvas && <p>Холст для Magnific · {state.preview.canvas.width} × {state.preview.canvas.height} px. Сохраняем результат в исходном размере.</p>}
        <p>Файлы для отправки: {state.preview.files.join(', ')}</p>
        <pre className="jm-prompt">{state.preview.prompt}</pre>
        {state.ready && <div className="jm-version-controls">
          <label><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)}/> Подтверждаю отправку файлов и запуск с расходом кредитов</label>
          <button type="button" className="jm-save" disabled={!confirmed || busy || state.preview.revision !== revision} onClick={() => void act(false)}>Запустить Magnific</button>
        </div>}
      </>}
    </>}
  </section>;
}
