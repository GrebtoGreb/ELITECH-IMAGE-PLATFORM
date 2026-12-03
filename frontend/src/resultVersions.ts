export type ResultVersion = {
  version_id: string;
  created_at: string;
  job_revision: number;
  result: { width: number; height: number; sha256: string };
  mask: { sha256: string; origin: 'job' | 'uploaded' } | null;
  qc: { qc: 'PASS' | 'FAIL' | 'NOT_RUN'; protection_violations?: number };
};

const API_BASE = import.meta.env.VITE_API_BASE_URL || 'http://localhost:8000';

export function resultVersionsUrl(jobId: string) {
  return API_BASE + '/api/jobs/' + encodeURIComponent(jobId) + '/versions';
}

export async function saveResultVersion(jobId: string, result: Blob, mask?: Blob) {
  const form = new FormData();
  form.append('result', result, 'result.png');
  if (mask) form.append('mask', mask, 'mask.png');
  const response = await fetch(resultVersionsUrl(jobId), { method: 'POST', body: form });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(typeof data.detail === 'string' ? data.detail : 'Не удалось сохранить версию');
  }
  return data as ResultVersion;
}
