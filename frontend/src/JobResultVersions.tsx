import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ReactCompareSlider, ReactCompareSliderImage } from 'react-compare-slider';
import { resultVersionsUrl, saveResultVersion, type ResultVersion } from './resultVersions';

type Props = { jobId: string; sourceUrl: string; archived?: boolean };

const quality = {
  PASS: 'QC пройден',
  FAIL: 'Есть изменения в защищённой зоне',
  NOT_RUN: 'Без проверки по маске',
};

export default function JobResultVersions({ jobId, sourceUrl, archived }: Props) {
  const [versions, setVersions] = useState<ResultVersion[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [viewMap, setViewMap] = useState(false);
  const [result, setResult] = useState<File | null>(null);
  const [mask, setMask] = useState<File | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const url = resultVersionsUrl(jobId);
  const selected = versions.find(version => version.version_id === selectedId);
  const assetUrl = selected ? url + '/' + selected.version_id + '/' : '';

  useEffect(() => {
    const request = new AbortController();
    fetch(url, { signal: request.signal }).then(async response => {
      if (!response.ok) throw new Error('Не удалось загрузить версии результата');
      const { items }: { items: ResultVersion[] } = await response.json();
      if (request.signal.aborted) return;
      setVersions(items);
      setSelectedId(items[0]?.version_id ?? '');
    }).catch(err => {
      if (!request.signal.aborted) setError(err instanceof Error ? err.message : 'Не удалось загрузить версии');
    }).finally(() => {
      if (!request.signal.aborted) setLoading(false);
    });
    return () => request.abort();
  }, [url]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!result || archived || saving) return;
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const saved = await saveResultVersion(jobId, result, mask ?? undefined);
      setVersions(current => current.some(version => version.version_id === saved.version_id) ? current : [saved, ...current]);
      setSelectedId(saved.version_id);
      setViewMap(false);
      setResult(null);
      setMask(null);
      form.current?.reset();
      setMessage('Версия сохранена');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить версию');
    } finally {
      setSaving(false);
    }
  }

  return <section className="jm-section" aria-labelledby="result-versions-heading">
    <h3 id="result-versions-heading">Версии результата</h3>
    {!archived && <form className="jm-version-controls" onSubmit={save} ref={form}>
      <label className="jm-edit-field">PNG результата
        <input type="file" accept="image/png" onChange={event => setResult(event.target.files?.[0] ?? null)} disabled={saving}/>
      </label>
      <label className="jm-edit-field">Маска версии (необязательно)
        <input type="file" accept="image/png" onChange={event => setMask(event.target.files?.[0] ?? null)} disabled={saving}/>
      </label>
      <button className="jm-save" type="submit" disabled={loading || saving || !result}>{saving ? 'Сохраняем…' : 'Сохранить версию'}</button>
    </form>}
    {error && <div role="alert" className="jm-error">{error}</div>}
    {message && <p role="status">{message}</p>}
    {loading ? <p>Загружаем версии…</p> : !selected ? <p className="jm-muted">Результаты пока не сохранены.</p> : <>
      <label className="jm-edit-field">Версия результата
        <select value={selectedId} onChange={event => { setSelectedId(event.target.value); setViewMap(false); setMessage(''); }}>
          {versions.map(version => <option value={version.version_id} key={version.version_id}>
            {new Date(version.created_at).toLocaleString('ru-RU')} · {version.version_id.slice(2, 10)}
          </option>)}
        </select>
      </label>
      <div className="jm-version-controls">
        <span>{quality[selected.qc.qc]} · {selected.result.width} × {selected.result.height} px · ревизия задания {selected.job_revision}</span>
        <a className="jm-action" href={assetUrl + 'result.png?download=true'}>Скачать PNG версии</a>
        <a className="jm-action" href={assetUrl + 'version.json?download=true'}>Скачать отчёт версии</a>
        {selected.mask && <a className="jm-action" href={assetUrl + 'mask.png?download=true'}>Скачать маску версии</a>}
        {selected.mask && <button className="jm-action" type="button" aria-pressed={viewMap} onClick={() => setViewMap(!viewMap)}>
          {viewMap ? 'Сравнить с исходником' : 'Показать карту изменений'}
        </button>}
      </div>
      <div className="jm-preview">
        {viewMap ? <img src={assetUrl + 'difference.png'} alt="Карта изменений версии"/> :
          <ReactCompareSlider className="jm-version-compare"
            itemOne={<ReactCompareSliderImage src={sourceUrl} alt="Исходник задания" style={{ objectFit:'contain' }}/>}
            itemTwo={<ReactCompareSliderImage src={assetUrl + 'result.png'} alt="Сохранённый результат" style={{ objectFit:'contain' }}/>} />}
      </div>
      {!viewMap && <div className="jm-version-controls"><span>Слева — исходник</span><span>Справа — сохранённая версия</span></div>}
    </>}
  </section>;
}
