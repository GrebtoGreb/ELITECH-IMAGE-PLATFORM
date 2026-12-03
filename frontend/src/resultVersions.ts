export type ResultVersion = {
  version_id: string;
  created_at: string;
  job_revision: number;
  result: { width: number; height: number; sha256: string };
  mask: { sha256: string; origin: 'job' | 'uploaded' } | null;
  qc: { qc: 'PASS' | 'FAIL' | 'NOT_RUN'; protection_violations?: number };
};

export type ResultApproval = { version_id: string; result_sha256: string; approved_at: string };
export type ApprovalState = { revision: number; approval?: ResultApproval };

const API_BASE = import.meta.env.VITE_API_BASE_URL || 'http://localhost:8000';

export function resultVersionsUrl(jobId: string) {
  return API_BASE + '/api/jobs/' + encodeURIComponent(jobId) + '/versions';
}

export async function setResultApproval(jobId: string, versionId: string | null, revision: number) {
  const response = await fetch(API_BASE + '/api/jobs/' + encodeURIComponent(jobId) + '/approval', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version_id: versionId, revision }),
  });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(typeof data.detail === 'string' ? data.detail : 'Не удалось сохранить решение по версии');
  }
  return data as ApprovalState;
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
