import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import DimensionStudio from './DimensionStudio';
import { Group, Image as KonvaImage, Layer, Line, Rect, Stage } from 'react-konva';
import { ReactCompareSlider, ReactCompareSliderImage } from 'react-compare-slider';
import { selectConnectedColorRegion, type ColorSelection } from './colorSelection';
import type { FooterMaskInput } from './FooterStudio';
import { makeFooterSelection, type FooterKind } from './footerEngine';
import { saveResultVersion } from './resultVersions';
import { Check, Download, Eraser, Hand, ImagePlus, Minus, Plus, RotateCcw, ShieldCheck, SquareDashedMousePointer, Pentagon } from 'lucide-react';

type Region = { x: number; y: number; width: number; height: number; kind: 'allow' | 'protect' };
type BrushStroke = { kind: 'allow' | 'protect'; points: number[]; size: number };
type PolygonRegion = { kind: 'allow' | 'protect'; points: number[] };
type PolygonAction = { type: 'polygon'; polygon: PolygonRegion; foreground?: boolean };
type MaskAction = { type: 'rect'; region: Region } | { type: 'brush'; stroke: BrushStroke } | PolygonAction | { type: 'raster'; region: ColorSelection & { kind: 'allow' | 'protect' } };
type RefinePoint = { x: number; y: number; kind: 'foreground' | 'background' };
type Tool = 'lock' | 'allow' | 'protect' | 'brush' | 'erase' | 'polygon-allow' | 'polygon-protect' | 'foreground' | 'smart-allow' | 'smart-protect' | 'object' | 'pan';
const isPolygonTool = (tool: Tool) => tool === 'polygon-allow' || tool === 'polygon-protect' || tool === 'foreground';
type JobOption = { job_id: string; source: { stored_name: string; original_name: string } };
const API_BASE = import.meta.env.VITE_API_BASE_URL || 'http://localhost:8000';

function useLoadedImage(src: string | null, crossOrigin = false) {
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  useEffect(() => {
    setImage(null);
    if (!src) return;
    const img = new Image();
    if (crossOrigin) img.crossOrigin = 'anonymous';
    img.onload = () => setImage(img);
    img.onerror = () => setImage(null);
    img.src = src;
    return () => { img.onload = null; img.onerror = null; };
  }, [src, crossOrigin]);
  return image;
}

function snapProtection(r: Region, width: number, height: number, tolerance: number): Region {
  const x = r.x <= tolerance ? 0 : Math.floor(r.x);
  const y = r.y <= tolerance ? 0 : Math.floor(r.y);
  const right = width - r.x - r.width <= tolerance ? width : Math.min(width, Math.ceil(r.x + r.width));
  const bottom = height - r.y - r.height <= tolerance ? height : Math.min(height, Math.ceil(r.y + r.height));
  return { x, y, width: right - x, height: bottom - y, kind: 'protect' };
}

// Separable square morphology; radius measured in original pixels.
function refineBinary(pixels: ImageData, radius: number) {
  if (!radius) return;
  const { width: w, height: h, data } = pixels;
  const r = Math.abs(radius), expand = radius > 0;
  const first = new Uint8Array(w * h), next = new Uint8Array(w * h);
  for (let i = 0; i < first.length; i++) first[i] = data[i * 4] >= 128 ? 1 : 0;
  const value = (sum: number, count: number) => expand ? Number(sum > 0) : Number(sum === count);
  for (let y = 0; y < h; y++) {
    let sum = 0;
    for (let x = 0; x <= Math.min(r, w - 1); x++) sum += first[y * w + x];
    for (let x = 0; x < w; x++) {
      next[y * w + x] = value(sum, Math.min(w - 1, x + r) - Math.max(0, x - r) + 1);
      if (x - r >= 0) sum -= first[y * w + x - r];
      if (x + r + 1 < w) sum += first[y * w + x + r + 1];
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = 0; y <= Math.min(r, h - 1); y++) sum += next[y * w + x];
    for (let y = 0; y < h; y++) {
      const i = (y * w + x) * 4;
      const v = 255 * value(sum, Math.min(h - 1, y + r) - Math.max(0, y - r) + 1);
      data[i] = data[i + 1] = data[i + 2] = v; data[i + 3] = 255;
      if (y - r >= 0) sum -= next[(y - r) * w + x];
      if (y + r + 1 < h) sum += next[(y + r + 1) * w + x];
    }
  }
}

function renderBinaryMask(width: number, height: number, actions: MaskAction[], inverted = false, locked: Region[] = [], refinement = 0, footerBase?: MaskAction): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Не удалось открыть Canvas');
  const ctx: CanvasRenderingContext2D = context;
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, width, height);
  // Inversion applies only to the base selection. Explicit protection always wins.
  const kindOf = (a: MaskAction) => a.type === 'brush' ? a.stroke.kind : a.type === 'polygon' ? a.polygon.kind : a.region.kind;
  const ordered = inverted ? actions.filter(a => kindOf(a) === 'allow') : actions;
  function paint(action: MaskAction) {
    const kind = action.type === 'rect' ? action.region.kind
      : action.type === 'brush' ? action.stroke.kind : action.type === 'polygon' ? action.polygon.kind : action.region.kind;
    ctx.fillStyle = kind === 'allow' ? '#ffffff' : '#000000';
    ctx.strokeStyle = ctx.fillStyle;
    if (action.type === 'raster') {
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(action.region.mask, 0, 0, width, height);
      ctx.restore();
    } else if (action.type === 'rect') {
      const r = action.region;
      ctx.fillRect(Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height));
    } else if (action.type === 'polygon') {
      const points = action.polygon.points;
      if (points.length >= 6) {
        ctx.beginPath();
        ctx.moveTo(points[0], points[1]);
        for (let i = 2; i < points.length; i += 2) ctx.lineTo(points[i], points[i + 1]);
        ctx.closePath();
        ctx.fill();
      }
    } else {
      const { points, size } = action.stroke;
      ctx.lineWidth = size;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(points[0], points[1]);
      for (let i = 2; i < points.length; i += 2) ctx.lineTo(points[i], points[i + 1]);
      if (points.length === 2) {
        ctx.arc(points[0], points[1], size / 2, 0, Math.PI * 2);
        ctx.fill();
      } else ctx.stroke();
    }
  }
  if (!inverted && footerBase) paint(footerBase);
  for (const action of ordered) paint(action);
  if (inverted) {
    const base = ctx.getImageData(0, 0, width, height);
    for (let i = 0; i < base.data.length; i += 4) {
      const v = base.data[i] >= 128 ? 0 : 255;
      base.data[i] = base.data[i + 1] = base.data[i + 2] = v;
      base.data[i + 3] = 255;
    }
    ctx.putImageData(base, 0, 0);
    if (footerBase) paint(footerBase);
    for (const action of actions.filter(a => kindOf(a) === 'protect')) paint(action);
  }
  if (refinement) {
    const adjusted = ctx.getImageData(0, 0, width, height);
    refineBinary(adjusted, refinement);
    ctx.putImageData(adjusted, 0, 0);
    if (inverted) for (const action of actions.filter(a => kindOf(a) === 'protect')) paint(action);
  }
  for (const region of locked) paint({ type: 'rect', region });
  // Brush edges are antialiased by Canvas; threshold to strict 0/255 before upload.
  const pixels = ctx.getImageData(0, 0, width, height);
  for (let i = 0; i < pixels.data.length; i += 4) {
    const binary = pixels.data[i] >= 128 ? 255 : 0;
    pixels.data[i] = binary;
    pixels.data[i + 1] = binary;
    pixels.data[i + 2] = binary;
    pixels.data[i + 3] = 255;
  }
  ctx.putImageData(pixels, 0, 0);
  return canvas;
}

type Props = {
  initialSourceUrl?: string | null;
  initialSourceName?: string | null;
  onUseFooter?: (input: FooterMaskInput) => void;
  footerCollision?: { source: HTMLImageElement; highlight: HTMLCanvasElement } | null;
  onDismissFooterCollision?: () => void;
};

export default function ImageVisualTools({ initialSourceUrl, initialSourceName, onUseFooter, footerCollision, onDismissFooterCollision }: Props) {
  const [localSource, setLocalSource] = useState<{ src: string; name: string } | null>(null);
  const [localResult, setLocalResult] = useState<{ src: string; name: string } | null>(null);
  const [pixelResult, setPixelResult] = useState<{ src: string; mask: HTMLCanvasElement; original: string; candidate: string; restored: number; changed: number; violations: number } | null>(null);
  const [diffResult, setDiffResult] = useState<{src: string; finalSrc: string; report: {mode: 'candidate' | 'final'; qc: string; width: number; height: number; allowed_pixels: number; protected_pixels: number; candidate_protected_changes: number; restored_pixels: number; final_changed_pixels: number; protection_violations: number; allowed_candidate_mismatches: number; map_counts: Record<string, number>}} | null>(null);
  const [diffBusy, setDiffBusy] = useState(false);
  const [diffMessage, setDiffMessage] = useState('');
  const [savingVersion, setSavingVersion] = useState(false);
  const [versionMessage, setVersionMessage] = useState<{ finalSrc: string; text: string; error?: boolean } | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const diffRequest = useRef(0);
  const [pixelBusy, setPixelBusy] = useState(false);
  const [pixelMessage, setPixelMessage] = useState('');
  const [compareFinal, setCompareFinal] = useState(false);
  const pixelRequest = useRef(0);
  const [tool, setTool] = useState<Tool>('allow');
  const [brushSize, setBrushSize] = useState(30);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [actions, setActions] = useState<MaskAction[]>([]);
  const [footerBase, setFooterBase] = useState<{ source: HTMLImageElement; kind: FooterKind; selection: ColorSelection } | null>(null);
  const [footerBaseBusy, setFooterBaseBusy] = useState(false);
  const footerBaseRequest = useRef(0);
  const [locked, setLocked] = useState<Region[]>([]);
  const [snap, setSnap] = useState(true);
  const [refinement, setRefinement] = useState(0);
  const [inverted, setInverted] = useState(false);
  const [maskView, setMaskView] = useState(false);
  const [draftStroke, setDraftStroke] = useState<BrushStroke | null>(null);
  const [polygonPoints, setPolygonPoints] = useState<number[]>([]);
  const [polygonHover, setPolygonHover] = useState<{ x: number; y: number } | null>(null);
  const [smartTolerance, setSmartTolerance] = useState(35);
  const [objectBox, setObjectBox] = useState<Region | null>(null);
  const [objectPending, setObjectPending] = useState<(ColorSelection & { kind: 'allow' | 'protect' }) | null>(null);
  const [objectBusy, setObjectBusy] = useState(false);
  const [refinePoints, setRefinePoints] = useState<RefinePoint[]>([]);
  const [refineMode, setRefineMode] = useState<'box' | 'foreground' | 'background'>('box');
  const proposalRequest = useRef(0);
  const [objectMessage, setObjectMessage] = useState('');
  const [pendingColorSelection, setPendingColorSelection] = useState<(ColorSelection & { kind: 'allow' | 'protect' }) | null>(null);
  const [jobs, setJobs] = useState<JobOption[]>([]);
  const [selectedJob, setSelectedJob] = useState('');
  const [jobStatus, setJobStatus] = useState('');
  const panOrigin = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const [compareFit, setCompareFit] = useState<'contain' | 'cover'>('contain');
  const [draft, setDraft] = useState<Region | null>(null);
  const [containerWidth, setContainerWidth] = useState(700);
  const [error, setError] = useState('');
  const holderRef = useRef<HTMLDivElement>(null);
  const dragOrigin = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const node = holderRef.current;
    if (!node) return;
    const observer = new ResizeObserver(entries => {
      setContainerWidth(Math.max(240, Math.floor(entries[0]?.contentRect.width || 700)));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (localSource) URL.revokeObjectURL(localSource.src);
    };
  }, [localSource]);

  useEffect(() => {
    return () => {
      if (localResult) URL.revokeObjectURL(localResult.src);
    };
  }, [localResult]);

  const [jobSource, setJobSource] = useState<{ src: string; name: string } | null>(null);
  const sourceUrl = localSource?.src || jobSource?.src || initialSourceUrl || null;
  const sourceName = localSource?.name || jobSource?.name || initialSourceName || 'source';
  const source = useLoadedImage(sourceUrl, Boolean(jobSource && !localSource));
  const [showDimensions, setShowDimensions] = useState(false);
  const collisionHighlight = footerCollision && footerCollision.source === source ? footerCollision.highlight : null;
  useEffect(() => {
    if (collisionHighlight) holderRef.current?.scrollIntoView({ block: 'center' });
  }, [collisionHighlight]);
  const result = localResult;
  const resultImage = useLoadedImage(result?.src || null);
  const dimensionsMatch = Boolean(source && resultImage &&
    source.naturalWidth === resultImage.naturalWidth &&
    source.naturalHeight === resultImage.naturalHeight);
  const canCompare = Boolean(source && result && resultImage && dimensionsMatch);

  const scale = source
    ? Math.min(1, Math.min(containerWidth / source.naturalWidth, 580 / source.naturalHeight))
    : 1;
  const displayWidth = source ? Math.round(source.naturalWidth * scale) : 0;
  const displayHeight = source ? Math.round(source.naturalHeight * scale) : 0;
  const imageScale = scale * zoom;
  const transform = {
    x: (containerWidth - (source?.naturalWidth || 0) * imageScale) / 2 + pan.x,
    y: (displayHeight - (source?.naturalHeight || 0) * imageScale) / 2 + pan.y,
  };
  const currentFooterBase = footerBase?.source === source ? footerBase : null;
  const footerBaseAction = useMemo<MaskAction | undefined>(() => currentFooterBase
    ? { type: 'raster', region: { ...currentFooterBase.selection, kind: 'allow' } }
    : undefined, [currentFooterBase]);
  const maskActions = useMemo(() => footerBaseAction ? [footerBaseAction, ...actions] : actions, [footerBaseAction, actions]);
  const finalMask = useMemo(() => source && (maskActions.length || locked.length)
    ? renderBinaryMask(source.naturalWidth, source.naturalHeight, actions, inverted, locked, refinement, footerBaseAction)
    : null, [source, actions, maskActions.length, inverted, locked, refinement, footerBaseAction]);
  const maskQC = useMemo(() => {
    if (!finalMask) return null;
    const pixels = finalMask.getContext('2d')!.getImageData(0, 0, finalMask.width, finalMask.height).data;
    let count = 0, invalid = 0, leaks = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] === 255) count++;
      if ((pixels[i] !== 0 && pixels[i] !== 255) || pixels[i] !== pixels[i+1] || pixels[i] !== pixels[i+2] || pixels[i+3] !== 255) invalid++;
    }
    for (const z of locked) for (let y = z.y; y < z.y + z.height; y++) for (let x = z.x; x < z.x + z.width; x++) {
      if (pixels[(y * finalMask.width + x) * 4] !== 0) leaks++;
    }
    return { percent: 100 * count / (finalMask.width * finalMask.height), invalid, leaks };
  }, [finalMask, locked]);
  const editablePercent = maskQC?.percent ?? 0;
  const canSendFooterMask = Boolean(source && source.getAttribute('src') === sourceUrl && finalMask && maskQC &&
    !maskQC.invalid && !maskQC.leaks && editablePercent > 0 && editablePercent < 100 &&
    !draft && !draftStroke && !polygonPoints.length && !objectBusy && !objectPending && !pendingColorSelection && !footerBaseBusy);
  const activePixelResult = pixelResult && pixelResult.mask === finalMask &&
    pixelResult.original === sourceUrl && pixelResult.candidate === result?.src ? pixelResult : null;
  useEffect(() => {
    pixelRequest.current++;
    setPixelBusy(false);
    setPixelMessage('');
    setPixelResult(null);
    setCompareFinal(false);
    return () => { pixelRequest.current++; };
  }, [sourceUrl, result?.src, finalMask]);
  useEffect(() => () => { if (pixelResult) URL.revokeObjectURL(pixelResult.src); }, [pixelResult]);

  const activeDiff = activePixelResult && diffResult?.finalSrc === activePixelResult.src ? diffResult : null;
  const canDownloadFinal = !!activeDiff && !diffBusy && !diffMessage &&
    activeDiff.report.qc === 'PASS' && activeDiff.report.protection_violations === 0 &&
    activeDiff.report.allowed_candidate_mismatches === 0;

  async function saveFinalVersion() {
    if (!selectedJob || !activePixelResult || !finalMask || !canDownloadFinal || savingVersion) return;
    const finalSrc = activePixelResult.src;
    setSavingVersion(true);
    setVersionMessage(null);
    try {
      const [response, mask] = await Promise.all([
        fetch(finalSrc),
        new Promise<Blob>((resolve, reject) => finalMask.toBlob(blob => blob
          ? resolve(blob) : reject(new Error('Не удалось создать PNG-маску')), 'image/png')),
      ]);
      if (!response.ok) throw new Error('Не удалось прочитать итоговое изображение');
      const version = await saveResultVersion(selectedJob, await response.blob(), mask);
      setVersionMessage({ finalSrc, text: `Сохранено в задании ${selectedJob} · ${version.version_id.slice(2, 10)}` });
    } catch (error) {
      setVersionMessage({ finalSrc, text: error instanceof Error ? error.message : 'Не удалось сохранить версию', error: true });
    } finally {
      setSavingVersion(false);
    }
  }
  useEffect(() => {
    diffRequest.current++;
    setDiffResult(null);
    setDiffBusy(false);
    setDiffMessage('');
    setShowDiff(false);
    return () => { diffRequest.current++; };
  }, [activePixelResult?.src]);
  useEffect(() => () => { if (diffResult) URL.revokeObjectURL(diffResult.src); }, [diffResult]);

  async function loadDifference(mode: 'candidate' | 'final') {
    if (!activePixelResult || !sourceUrl || !result || !finalMask || diffBusy) return;
    const id = ++diffRequest.current;
    const finalSrc = activePixelResult.src;
    setDiffBusy(true);
    setDiffResult(null);
    setShowDiff(false);
    setDiffMessage('');
    try {
      const responses = await Promise.all([fetch(sourceUrl), fetch(result.src), fetch(finalSrc)]);
      if (responses.some(r => !r.ok)) throw new Error('Не удалось прочитать изображения');
      const [original, candidate, final] = await Promise.all(responses.map(r => r.blob()));
      const mask = await new Promise<Blob>((resolve, reject) => finalMask.toBlob(b => b ? resolve(b) : reject(new Error('Ошибка PNG-маски')), 'image/png'));
      const form = new FormData();
      form.append('original', original, sourceName);
      form.append('candidate', candidate, result.name);
      form.append('final', final, 'final.png');
      form.append('mask', mask, 'mask.png');
      form.append('mode', mode);
      const response = await fetch(API_BASE + '/api/difference-map/preview', {method: 'POST', body: form});
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const raw = response.headers.get('X-Difference-Report');
      if (!raw) throw new Error('Отсутствует отчёт QC');
      const report = JSON.parse(raw);
      const keys = ['allowed_pixels', 'protected_pixels', 'candidate_protected_changes', 'restored_pixels', 'final_changed_pixels', 'protection_violations', 'allowed_candidate_mismatches'];
      if (report.mode !== mode || !['PASS','FAIL'].includes(report.qc) || report.width !== finalMask.width || report.height !== finalMask.height || keys.some(k => !Number.isSafeInteger(report[k]) || report[k] < 0) || !report.map_counts || ['allowed_changed','restored','violation','unchanged'].some(k => !Number.isSafeInteger(report.map_counts[k]) || report.map_counts[k] < 0) || Object.values(report.map_counts).reduce<number>((sum, n) => sum + Number(n), 0) !== finalMask.width * finalMask.height) throw new Error('Некорректный отчёт QC');
      const blob = await response.blob();
      if (blob.type !== 'image/png') throw new Error('Ожидался PNG');
      if (id !== diffRequest.current) return;
      setDiffResult({src: URL.createObjectURL(blob), finalSrc, report});
      setShowDiff(true);
    } catch (err) {
      if (id === diffRequest.current) setDiffMessage('Ошибка DIFFERENCE MAP: ' + (err instanceof Error ? err.message : String(err)));
    } finally {
      if (id === diffRequest.current) setDiffBusy(false);
    }
  }

  function downloadDifferenceReport() {
    if (!activeDiff) return;
    const blob = new Blob([JSON.stringify({original_name: sourceName, candidate_name: result?.name, ...activeDiff.report}, null, 2)], {type:'application/json'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = sourceName.replace(/\.[^.]+$/, '') + '_difference_' + activeDiff.report.mode + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function applyPixelLock() {
    if (!sourceUrl || !result || !finalMask || !dimensionsMatch || pixelBusy || !maskQC || maskQC.invalid || maskQC.leaks) return;
    const id = ++pixelRequest.current;
    setPixelBusy(true);
    setPixelResult(null);
    setCompareFinal(false);
    setPixelMessage('Локальное восстановление защищённых пикселей…');
    try {
      const [originalResponse, candidateResponse] = await Promise.all([fetch(sourceUrl), fetch(result.src)]);
      if (!originalResponse.ok || !candidateResponse.ok) throw new Error('Не удалось прочитать изображения');
      const maskBlob = await new Promise<Blob>((resolve, reject) => finalMask.toBlob(b => b ? resolve(b) : reject(new Error('Не удалось создать PNG-маску')), 'image/png'));
      const form = new FormData();
      form.append('original', await originalResponse.blob(), sourceName);
      form.append('candidate', await candidateResponse.blob(), result.name);
      form.append('mask', maskBlob, 'mask.png');
      const response = await fetch(API_BASE + '/api/pixel-lock/preview', { method: 'POST', body: form });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(typeof data?.detail === 'string' ? data.detail : 'HTTP ' + response.status);
      }
      const metric = (key: string) => {
        const raw = response.headers.get(key);
        if (raw === null || !/^\d+$/.test(raw)) throw new Error('Отсутствуют корректные показатели QC');
        return Number(raw);
      };
      const restored = metric('X-Pixel-Lock-Protected-Changes');
      const changed = metric('X-Pixel-Lock-Result-Changes');
      const violations = metric('X-Pixel-Lock-Violations');
      if (response.headers.get('X-Pixel-Lock-QC') !== 'PASS' || violations !== 0) throw new Error('PIXEL LOCK QC не пройден');
      const blob = await response.blob();
      if (blob.type !== 'image/png') throw new Error('Ожидался PNG');
      if (id !== pixelRequest.current) return;
      setPixelResult({ src: URL.createObjectURL(blob), mask: finalMask, original: sourceUrl, candidate: result.src, restored, changed, violations });
      setCompareFinal(true);
      setPixelMessage('PIXEL LOCK QC: PASS. Результат готов к проверке.');
    } catch (err) {
      if (id === pixelRequest.current) setPixelMessage('Ошибка PIXEL LOCK: ' + (err instanceof Error ? err.message : String(err)));
    } finally {
      if (id === pixelRequest.current) setPixelBusy(false);
    }
  }


  async function refreshJobs() {
    try {
      const response = await fetch(API_BASE + '/api/jobs?limit=500');
      if (!response.ok) throw new Error('API недоступен');
      const data = await response.json();
      setJobs((data.items || []).filter((j: { status: string; archived: boolean }) => j.status === 'DRAFT' && !j.archived));
      setJobStatus('Выбери черновик для привязки маски.');
    } catch { setJobStatus('Не удалось загрузить задания. Проверь запуск Backend на localhost:8000.'); }
  }

  function chooseJob(jobId: string) {
    setSelectedJob(jobId);
    const job = jobs.find(item => item.job_id === jobId);
    if (!job) { setJobSource(null); return; }
    setLocalSource(null);
    setJobSource({
      src: API_BASE + '/api/jobs/' + jobId + '/files/' + encodeURIComponent(job.source.stored_name),
      name: job.source.original_name,
    });
    resetEdits();
    setJobStatus('Исходник выбран из задания ' + jobId + '. Маска будет отдельным файлом.');
  }

  function resetEdits() {
    setActions([]);
    footerBaseRequest.current++;
    setFooterBase(null);
    setFooterBaseBusy(false);
    setLocked([]);
    setRefinement(0);
    setInverted(false);
    setMaskView(false);
    setDraft(null);
    setDraftStroke(null);
    setPolygonPoints([]);
    setPolygonHover(null);
    setPendingColorSelection(null);
    proposalRequest.current++;
    setObjectBusy(false);
    setRefinePoints([]);
    setRefineMode('box');
    setObjectBox(null);
    setObjectPending(null);
    setObjectMessage('');
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }

  async function saveMaskToJob() {
    if (!selectedJob || !maskActions.length || !finalMask) return;
    setJobStatus('Сохраняем PNG-маску…');
    try {
      const url = finalMask.toDataURL('image/png');
      const binary = await (await fetch(url)).blob();
      const form = new FormData();
      form.append('file', binary, sourceName.replace(/\.[^.]+$/, '') + '_mask.png');
      const res = await fetch(API_BASE + '/api/jobs/' + selectedJob + '/mask', { method: 'POST', body: form });
      const data = await res.json();
      if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'HTTP ' + res.status);
      setJobStatus('Маска сохранена в ' + selectedJob + ' · ревизия ' + data.revision + ' · ' + data.mask.stored_name);
    } catch (err) {
      setJobStatus('Ошибка сохранения: ' + (err instanceof Error ? err.message : String(err)));
    }
  }

  function uploadSource(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError('Для маски выберите изображение JPG, PNG или WEBP.');
      return;
    }
    setSelectedJob('');
    setJobSource(null);
    setLocalSource({ src: URL.createObjectURL(file), name: file.name });
    resetEdits();
    setError('');
  }

  function uploadResult(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      setError('Для сравнения выберите фотографию JPG, PNG или WEBP.');
      return;
    }
    if (/(?:^|[_\-\s])(?:edit[_\-\s]?)?mask(?:[_\-\s.]|$)/i.test(file.name)) {
      setError('Выбран файл маски, а не отредактированное изображение. Загрузите другую версию фотографии.');
      return;
    }
    setLocalResult({ src: URL.createObjectURL(file), name: file.name });
    setError('');
  }

  function point(stage: any) {
    if (!source || !stage) return null;
    const pos = stage.getPointerPosition();
    if (!pos) return null;
    return {
      x: Math.max(0, Math.min(source.naturalWidth, (pos.x - transform.x) / imageScale)),
      y: Math.max(0, Math.min(source.naturalHeight, (pos.y - transform.y) / imageScale)),
    };
  }

  function begin(event: any) {
    const stage = event.target.getStage();
    const pos = point(stage);
    if (!pos) return;
    if ((maskView || inverted) && tool !== 'pan' && tool !== 'lock') return;
    if (tool === 'object' && objectBusy) return;
    if (tool === 'object' && refineMode !== 'box') {
      if (!objectBox || !source || refinePoints.length >= 100) return;
      const x = Math.min(source.naturalWidth - 1, Math.floor(pos.x));
      const y = Math.min(source.naturalHeight - 1, Math.floor(pos.y));
      if (refineMode === 'foreground' && (x < Math.floor(objectBox.x) || y < Math.floor(objectBox.y)
          || x >= Math.floor(objectBox.x) + Math.floor(objectBox.width)
          || y >= Math.floor(objectBox.y) + Math.floor(objectBox.height))) {
        setObjectMessage('Точка товара должна быть внутри рамки.');
        return;
      }
      setRefinePoints(current => [...current, { x, y, kind: refineMode }]);
      setObjectPending(null);
      setObjectMessage('Точка добавлена. Пересчитайте маску.');
      return;
    }
    if (tool === 'smart-allow' || tool === 'smart-protect') {
      if (!source) return;
      try {
        const kind = tool === 'smart-allow' ? 'allow' : 'protect';
        const selection = selectConnectedColorRegion(source, pos.x, pos.y, smartTolerance, kind);
        setPendingColorSelection({ ...selection, kind });
        setError('Предпросмотр области готов. Проверьте границы и подтвердите добавление.');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Ошибка выделения области');
      }
      return;
    }
    if (isPolygonTool(tool)) {
      setPolygonPoints(current => [...current, pos.x, pos.y]);
      return;
    }
    if (tool === 'pan') {
      const p = stage.getPointerPosition();
      if (p) panOrigin.current = { x: p.x, y: p.y, px: pan.x, py: pan.y };
      return;
    }
    if (tool === 'brush' || tool === 'erase') {
      setDraftStroke({ kind: tool === 'brush' ? 'allow' : 'protect', size: brushSize, points: [pos.x, pos.y] });
      return;
    }
    dragOrigin.current = pos;
    if (tool === 'object') { setObjectPending(null); setObjectBox(null); setObjectMessage(''); setRefinePoints([]); }
    setDraft({ ...pos, width: 0, height: 0, kind: tool === 'protect' || tool === 'lock' ? 'protect' : 'allow' });
  }

  function move(event: any) {
    const stage = event.target.getStage();
    if (panOrigin.current) {
      const p = stage.getPointerPosition();
      if (p) setPan({ x: panOrigin.current.px + p.x - panOrigin.current.x, y: panOrigin.current.py + p.y - panOrigin.current.y });
      return;
    }
    const pos = point(stage);
    if (!pos) return;
    if (isPolygonTool(tool) && polygonPoints.length) {
      setPolygonHover(pos);
      return;
    }
    if (draftStroke) {
      setDraftStroke(prev => prev ? { ...prev, points: [...prev.points, pos.x, pos.y] } : null);
      return;
    }
    if (!dragOrigin.current) return;
    const start = dragOrigin.current;
    setDraft({
      x: Math.min(start.x, pos.x),
      y: Math.min(start.y, pos.y),
      width: Math.abs(pos.x - start.x),
      height: Math.abs(pos.y - start.y),
      kind: tool === 'allow' ? 'allow' : 'protect',
    });
  }

  function finish() {
    panOrigin.current = null;
    dragOrigin.current = null;
    if (draft && draft.width >= 2 && draft.height >= 2) {
      if (tool === 'object') setObjectBox(draft);
      else if (tool === 'lock' && source) {
        const zone = snapProtection(draft, source.naturalWidth, source.naturalHeight, snap ? 12 / imageScale : 0);
        setLocked(current => [...current, zone]);
      }
      else setActions(current => [...current, { type: 'rect', region: draft }]);
    }
    if (draftStroke) setActions(current => [...current, { type: 'brush', stroke: draftStroke }]);
    setDraft(null);
    setDraftStroke(null);
  }

  function completePolygon() {
    if (polygonPoints.length < 6) {
      setError('Для замыкания контура укажите минимум три точки.');
      return;
    }
    const kind = tool === 'polygon-allow' ? 'allow' : 'protect';
    setActions(current => [...current, { type: 'polygon', polygon: { kind, points: polygonPoints }, foreground: tool === 'foreground' }]);
    setPolygonPoints([]);
    setPolygonHover(null);
    setError('');
  }

  function selectTool(next: Tool) {
    if (polygonPoints.length) {
      setError('Незавершённый контур сброшен при переключении инструмента.');
      setPolygonPoints([]);
      setPolygonHover(null);
    }
    setPendingColorSelection(null);
    proposalRequest.current++;
    setObjectBusy(false);
    setRefinePoints([]);
    setRefineMode('box');
    setObjectBox(null);
    setObjectPending(null);
    setObjectMessage('');
    setTool(next);
  }

  async function proposeObjectMask() {
    if (!objectBox || !sourceUrl || !source || objectBusy) return;
    const requestId = ++proposalRequest.current;
    setObjectBusy(true);
    setObjectMessage('Локальное выделение объекта…');
    setObjectPending(null);
    try {
      const fileResponse = await fetch(sourceUrl);
      if (!fileResponse.ok) throw new Error('Не удалось получить изображение');
      const originalBlob = await fileResponse.blob();
      const form = new FormData();
      form.append('file', originalBlob, sourceName);
      form.append('x', String(Math.floor(objectBox.x)));
      form.append('y', String(Math.floor(objectBox.y)));
      form.append('width', String(Math.floor(objectBox.width)));
      form.append('height', String(Math.floor(objectBox.height)));
      form.append('points', JSON.stringify(refinePoints));
      const response = await fetch(API_BASE + '/api/segmentation/preview', { method: 'POST', body: form });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(typeof data?.detail === 'string' ? data.detail : 'Ошибка API ' + response.status);
      }
      const resultBlob = await response.blob();
      const url = URL.createObjectURL(resultBlob);
      let image: HTMLImageElement;
      try {
        image = await new Promise<HTMLImageElement>((resolve, reject) => {
          const loaded = new Image();
          loaded.onload = () => resolve(loaded);
          loaded.onerror = () => reject(new Error('Не удалось прочитать маску предпросмотра'));
          loaded.src = url;
        });
      } finally { URL.revokeObjectURL(url); }
      const width = image.naturalWidth, height = image.naturalHeight;
      const mask = document.createElement('canvas'), overlay = document.createElement('canvas');
      mask.width = overlay.width = width;
      mask.height = overlay.height = height;
      const ctx = mask.getContext('2d'), overlayCtx = overlay.getContext('2d');
      if (!ctx || !overlayCtx) throw new Error('Canvas недоступен');
      ctx.drawImage(image, 0, 0);
      const pixels = ctx.getImageData(0, 0, width, height);
      const displayPixels = overlayCtx.createImageData(width, height);
      let selected = 0;
      for (let i = 0; i < pixels.data.length; i += 4) {
        const alpha = pixels.data[i + 3] >= 128 ? 255 : 0;
        pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = 255;
        pixels.data[i + 3] = alpha;
        if (alpha) {
          selected++;
          displayPixels.data[i] = 63;
          displayPixels.data[i + 1] = 220;
          displayPixels.data[i + 2] = 113;
          displayPixels.data[i + 3] = 145;
        }
      }
      ctx.putImageData(pixels, 0, 0);
      overlayCtx.putImageData(displayPixels, 0, 0);
      if (!selected) throw new Error('Область объекта пуста');
      if (requestId !== proposalRequest.current) return;
      setObjectPending({ mask, overlay, width, height, coverage: selected / (width * height), kind: 'allow' });
      setObjectMessage('Это только предложение: проверьте границы, затем подтвердите или измените рамку.');
    } catch (err) {
      if (requestId === proposalRequest.current) setObjectMessage('Ошибка: ' + (err instanceof Error ? err.message : String(err)));
    } finally { if (requestId === proposalRequest.current) setObjectBusy(false); }
  }

  function downloadMask() {
    if (!maskActions.length || !finalMask) {
      setError('Сначала создайте разрешённую или защищённую область.');
      return;
    }
    try {
      const url = finalMask.toDataURL('image/png');
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = sourceName.replace(/\.[^.]+$/, '') + '_edit_mask.png';
      anchor.click();
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка экспорта маски');
    }
  }

  async function addFooterBase(kind: FooterKind) {
    if (!source || footerBaseBusy) return;
    const request = ++footerBaseRequest.current;
    setFooterBaseBusy(true);
    setError('');
    try {
      const selection = await makeFooterSelection(kind, source.naturalWidth, source.naturalHeight);
      if (request === footerBaseRequest.current) {
        setFooterBase({ source, kind, selection });
      }
    } catch (err) {
      if (request === footerBaseRequest.current) setError(err instanceof Error ? err.message : 'Не удалось построить контур футера');
    } finally {
      if (request === footerBaseRequest.current) setFooterBaseBusy(false);
    }
  }

  return (
    <section className="visual-tools">
      <div className="eyebrow">IMAGE EDITING TOOLKIT · EXPERIMENTAL</div>
      <h1>Маски и <em>сравнение</em></h1>
      <p className="visual-lead">
        Отмечайте области, которые AI разрешено менять. Всё чёрное в экспортированной маске защищено,
        белое — разрешено для редактирования. Маска всегда сохраняется в разрешении оригинала.
      </p>
      <button type="button" aria-expanded={showDimensions} disabled={!source} onClick={() => setShowDimensions(value => !value)}>
        {showDimensions ? 'Свернуть размеры' : 'Добавить размеры'}
      </button>
      {!source && <p>Для разметки размеров сначала загрузите оригинал.</p>}
      {source && sourceUrl && source.getAttribute('src') === sourceUrl && <div hidden={!showDimensions}>
        <DimensionStudio key={sourceUrl} source={source} name={localSource?.name || jobSource?.name || initialSourceName || 'ELITECH'}/>
      </div>}
      <div className="visual-grid">
        <section className="visual-panel">
          <div className="visual-panel-title"><SquareDashedMousePointer size={20}/><h2>Редактор маски</h2></div>
          <div className="visual-picker">
            <label>Загрузить оригинал<input type="file" accept="image/jpeg,image/png,image/webp" onChange={uploadSource}/></label>
            <span>{source ? sourceName : 'Изображение не выбрано'}</span>
          </div>
          <div className="visual-job-link">
            <button type="button" onClick={refreshJobs}>Загрузить задания</button>
            <select aria-label="Черновик для сохранения маски" value={selectedJob} onChange={e => chooseJob(e.target.value)}>
              <option value="">Без привязки к заданию</option>
              {jobs.map(job => <option key={job.job_id} value={job.job_id}>{job.job_id} · {job.source.original_name}</option>)}
            </select>
          </div>
          {jobStatus && <p className="visual-job-status">{jobStatus}</p>}
          <div className="visual-toolbar">
            <button type="button" className={tool === 'allow' ? 'active' : ''} onClick={() => selectTool('allow')}>
              <SquareDashedMousePointer size={15}/> Прямоугольник +
            </button>
            <button type="button" className={tool === 'protect' ? 'active' : ''} onClick={() => selectTool('protect')}>
              <ShieldCheck size={15}/> Прямоугольник −
            </button>
            <button type="button" className={tool === 'brush' ? 'active' : ''} onClick={() => selectTool('brush')}>
              <Plus size={15}/> Кисть
            </button>
            <button type="button" className={tool === 'erase' ? 'active' : ''} onClick={() => selectTool('erase')}>
              <Eraser size={15}/> Защитная кисть
            </button>
            <button type="button" className={tool === 'polygon-allow' ? 'active' : ''} onClick={() => selectTool('polygon-allow')}>
              <Pentagon size={15}/> Контур +
            </button>
            <button type="button" className={tool === 'polygon-protect' ? 'active' : ''} onClick={() => selectTool('polygon-protect')}>
              <ShieldCheck size={15}/> Контур −
            </button>
            {onUseFooter && <button type="button" className={tool === 'foreground' ? 'active' : ''} onClick={() => selectTool('foreground')}>
              <Pentagon size={15}/> Передний план футера
            </button>}
            <button type="button" className={tool === 'smart-allow' ? 'active' : ''} onClick={() => selectTool('smart-allow')}>
              <Plus size={15}/> По цвету +
            </button>
            <button type="button" className={tool === 'smart-protect' ? 'active' : ''} onClick={() => selectTool('smart-protect')}>
              <ShieldCheck size={15}/> По цвету −
            </button>
            <button type="button" className={tool === 'object' ? 'active' : ''} onClick={() => selectTool('object')}>
              <Pentagon size={15}/> Выделить объект
            </button>
            <button type="button" className={tool === 'lock' ? 'active' : ''} onClick={() => { selectTool('lock'); setMaskView(false); }}>
              <ShieldCheck size={15}/> Зафиксировать защиту
            </button>
            <button type="button" className={tool === 'pan' ? 'active' : ''} onClick={() => selectTool('pan')}>
              <Hand size={15}/> Рука
            </button>
            <button type="button" onClick={() => { setActions(current => current.slice(0, -1)); setInverted(false); setMaskView(false); }} disabled={!actions.length}>
              <RotateCcw size={15}/> Отменить
            </button>
            <button type="button" onClick={() => resetEdits()} disabled={!maskActions.length && !locked.length && zoom === 1 && !footerBaseBusy}>
              <Minus size={15}/> Сброс
            </button>
          </div>
          {onUseFooter && <div className="visual-polygon-controls">
            <span>Контур нового футера</span>
            <button type="button" disabled={!source || footerBaseBusy} aria-pressed={currentFooterBase?.kind === 'FOOTER_01'} onClick={() => addFooterBase('FOOTER_01')}>FOOTER 01</button>
            <button type="button" disabled={!source || footerBaseBusy} aria-pressed={currentFooterBase?.kind === 'FOOTER_02'} onClick={() => addFooterBase('FOOTER_02')}>FOOTER 02</button>
            {currentFooterBase && <button type="button" onClick={() => {
              footerBaseRequest.current++;
              setFooterBase(null);
              setFooterBaseBusy(false);
            }}>Убрать контур футера</button>}
          </div>}
          {isPolygonTool(tool) && (
            <div className="visual-polygon-controls">
              <span>{polygonPoints.length / 2} точек. {tool === 'foreground' ? 'Обведите товар или текст, который должен остаться поверх футера.' : 'Щёлкай по краю товара, затем замкни контур.'}</span>
              <button type="button" onClick={completePolygon} disabled={polygonPoints.length < 6}><Check size={14}/> Замкнуть</button>
              <button type="button" onClick={() => setPolygonPoints(current => current.slice(0, -2))} disabled={!polygonPoints.length}>Убрать точку</button>
              <button type="button" onClick={() => { setPolygonPoints([]); setPolygonHover(null); }}>Отмена</button>
            </div>
          )}
          {(tool === 'smart-allow' || tool === 'smart-protect') && (
            <div className="visual-polygon-controls">
              <label>Похожесть цвета: {smartTolerance}
                <input aria-label="Допуск цветового выделения" type="range" min="10" max="100" step="5"
                  value={smartTolerance} onChange={e => { setSmartTolerance(Number(e.target.value)); setPendingColorSelection(null); }}/>
              </label>
              <span>Щёлкните по нужному участку изображения. Локальный алгоритм выберет связные пиксели похожего цвета; это не распознавание всего товара.</span>
              {pendingColorSelection && <>
                <span>Предпросмотр: ≈{(pendingColorSelection.coverage * 100).toFixed(1)}% изображения.</span>
                <button type="button" onClick={() => {
                  setActions(current => [...current, { type: 'raster', region: pendingColorSelection }]);
                  setPendingColorSelection(null); setError('');
                }}>Принять область</button>
                <button type="button" onClick={() => { setPendingColorSelection(null); setError(''); }}>Отмена</button>
              </>}
            </div>
          )}
          {tool === 'object' && (
            <div className="visual-polygon-controls">
              <span>Обведите товар прямоугольником, оставив немного фона по краям. Локальный GrabCut предложит маску — автоматическое распознавание не гарантируется.</span>
              <button type="button" onClick={proposeObjectMask} disabled={!objectBox || objectBusy}>
                {objectBusy ? 'Выделение…' : refinePoints.length ? 'Пересчитать маску' : 'Предложить маску'}
              </button>
              {objectBox && <>
                <button type="button" disabled={objectBusy} onClick={() => setRefineMode('foreground')} className={refineMode === 'foreground' ? 'active' : ''}>Это товар +</button>
                <button type="button" disabled={objectBusy} onClick={() => setRefineMode('background')} className={refineMode === 'background' ? 'active' : ''}>Это фон −</button>
                <button type="button" disabled={objectBusy} onClick={() => { setRefineMode('box'); }}>Новая рамка</button>
                <button type="button" disabled={objectBusy || !refinePoints.length} onClick={() => {
                  setRefinePoints(p => p.slice(0, -1)); setObjectPending(null); setObjectMessage('Пересчитайте маску.');
                }}>Убрать точку</button>
                <span>Точки: {refinePoints.length}/100. Добавьте точки и пересчитайте маску.</span>
              </>}
              {objectPending && <>
                <span>Предложение: ≈{(objectPending.coverage * 100).toFixed(1)}% изображения. Проверьте границы!</span>
                <button type="button" onClick={() => {
                  setActions(current => [...current, { type: 'raster', region: objectPending }]);
                  setObjectPending(null); setObjectBox(null); setRefinePoints([]); setRefineMode('box');
                  setObjectMessage('Маска добавлена. Уточните её кистями или защитными контурами перед сохранением.');
                }}>Принять маску</button>
              </>}
              <button type="button" onClick={() => {
                proposalRequest.current++; setObjectBusy(false); setRefinePoints([]); setRefineMode('box'); setObjectBox(null); setObjectPending(null); setObjectMessage('');
              }} disabled={!objectBox && !objectPending && !objectBusy}>Отмена</button>
              {objectMessage && <span role="status">{objectMessage}</span>}
            </div>
          )}
          <div className="visual-brush-controls">
            <label>Диаметр кисти: {brushSize} px <input aria-label="Диаметр кисти" type="range" min="5" max="150" value={brushSize} onChange={e => setBrushSize(Number(e.target.value))}/></label>
            <label>Масштаб: {Math.round(zoom * 100)}% <input aria-label="Масштаб" type="range" min="1" max="5" step="0.25" value={zoom} onChange={e => setZoom(Number(e.target.value))}/></label>
            <button type="button" onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }); }}>100%</button>
          </div>
          <div className="visual-polygon-controls">
            <button type="button" disabled={!finalMask} onClick={() => { if (maskView && inverted) selectTool('lock'); setMaskView(v => !v); }}>{maskView ? 'Показать оригинал' : 'Чёрно-белая маска'}</button>
            <button type="button" disabled={!finalMask || !actions.some(a => (a.type === 'brush' ? a.stroke.kind : a.type === 'polygon' ? a.polygon.kind : a.region.kind) === 'allow') || !!objectPending || objectBusy || !!pendingColorSelection || !!draft || !!draftStroke || polygonPoints.length > 0}
              onClick={() => { setInverted(v => !v); setMaskView(true); }}>
              {inverted ? 'Вернуть выделение' : 'Инвертировать выделение'}
            </button>
            <span>{inverted ? 'Инверсия: явные защитные области остаются чёрными. Для обычных правок верните исходное выделение. Независимую защиту можно добавить в режиме оригинала.' : maskView ? 'Просмотр итоговой маски: белое — разрешено, чёрное — защищено. Для правок вернитесь к оригиналу.' : 'Проверяйте итоговую маску перед сохранением.'}</span>
          </div>
          <div className="visual-polygon-controls">
            <span>Независимая защита: {locked.length} зон. Выделите логотип, текст или плашку прямоугольником инструментом «Зафиксировать защиту». Эти зоны всегда чёрные в итоговой маске.</span>
            <button type="button" disabled={!locked.length} onClick={() => { if (window.confirm('Удалить последнюю независимую защитную зону?')) setLocked(z => z.slice(0, -1)); }}>Снять последнюю защиту</button>
          </div>
          <div className="visual-polygon-controls">
            <label><input type="checkbox" checked={snap} onChange={e => setSnap(e.target.checked)}/> Привязка защитных зон к краям (12 экранных px)</label>
            <label>Граница разрешённой области: {refinement > 0 ? '+' : ''}{refinement} px
              <input type="range" aria-label="Расширение или сужение маски" min="-10" max="10" step="1" value={refinement} disabled={!maskActions.length} onChange={e => { setRefinement(Number(e.target.value)); setMaskView(true); }}/>
            </label>
            <button type="button" onClick={() => setRefinement(0)} disabled={!refinement}>Сброс границы</button>
            <span>Плюс расширяет белую область, минус сужает. Независимые зоны защиты не изменяются.</span>
            {maskQC && <span role="status">MASK QC: {maskQC.invalid || maskQC.leaks ? 'FAIL' : 'PASS'} · небинарные пиксели: {maskQC.invalid} · нарушения защиты: {maskQC.leaks}{editablePercent === 0 || editablePercent === 100 ? ' · Внимание: одноцветная маска' : ''}</span>}
          </div>
          {collisionHighlight && <div className="visual-polygon-controls">
            <span>Пересечения с последнего предпросмотра FOOTER RND</span>
            <button type="button" onClick={onDismissFooterCollision}>Скрыть отметки</button>
          </div>}
          <div className="visual-stage-holder" ref={holderRef}>
            {source ? (
              <Stage
                width={containerWidth} height={displayHeight}
                onMouseDown={begin} onMouseMove={move} onMouseUp={finish} onMouseLeave={finish}
                onTouchStart={begin} onTouchMove={move} onTouchEnd={finish}
                style={{ cursor: tool === 'pan' ? 'grab' : 'crosshair', touchAction: 'none' }}
              >
                <Layer>
                  <Group x={transform.x} y={transform.y} scaleX={imageScale} scaleY={imageScale}>
                    <KonvaImage image={source} width={source.naturalWidth} height={source.naturalHeight}/>
                    {!maskView && !inverted && [...maskActions, ...(draft ? [{ type: 'rect' as const, region: draft }] : []),
                      ...(draftStroke ? [{ type: 'brush' as const, stroke: draftStroke }] : [])].map((action, index) =>
                      action.type === 'rect' ?
                        <Rect key={index}
                          x={action.region.x} y={action.region.y}
                          width={action.region.width} height={action.region.height}
                          fill={action.region.kind === 'allow' ? 'rgba(78,216,118,0.25)' : 'rgba(235,65,67,0.26)'}
                          stroke={action.region.kind === 'allow' ? '#63db84' : '#fa6063'}
                          strokeWidth={1.5 / imageScale} listening={false}
                        /> :
                        action.type === 'raster' ?
                        <KonvaImage key={index} image={action.region.overlay} width={source.naturalWidth}
                          height={source.naturalHeight} listening={false}/> :
                        action.type === 'polygon' ?
                        <Line key={index} points={action.polygon.points} closed
                          fill={action.polygon.kind === 'allow' ? 'rgba(78,216,118,0.28)' : 'rgba(235,65,67,0.3)'}
                          stroke={action.polygon.kind === 'allow' ? '#63db84' : '#fa6063'}
                          strokeWidth={2 / imageScale} listening={false}/> :
                        <Line key={index} points={action.stroke.points} strokeWidth={action.stroke.size}
                          stroke={action.stroke.kind === 'allow' ? 'rgba(82,231,125,0.72)' : 'rgba(255,80,90,0.72)'}
                          lineCap="round" lineJoin="round" listening={false}/>
                    )}
                    {!maskView && !inverted && objectPending && (
                      <KonvaImage image={objectPending.overlay} width={source.naturalWidth}
                        height={source.naturalHeight} listening={false}/>
                    )}
                    {!maskView && !inverted && objectBox && !objectPending && (
                      <Rect x={objectBox.x} y={objectBox.y} width={objectBox.width} height={objectBox.height}
                        stroke="#f6c55e" strokeWidth={2 / imageScale} dash={[9 / imageScale, 5 / imageScale]}
                        listening={false}/>
                    )}
                    {!maskView && !inverted && tool === 'object' && refinePoints.map((p, i) => (
                      <Group key={'refine-' + i} x={p.x} y={p.y} listening={false}>
                        <Rect x={-6 / imageScale} y={-6 / imageScale} width={12 / imageScale} height={12 / imageScale}
                          cornerRadius={6 / imageScale} fill={p.kind === 'foreground' ? '#16a34a' : '#dc2626'} stroke="white" strokeWidth={1 / imageScale}/>
                        <Line points={[-3 / imageScale, 0, 3 / imageScale, 0]} stroke="white" strokeWidth={1.5 / imageScale}/>
                        {p.kind === 'foreground' && <Line points={[0, -3 / imageScale, 0, 3 / imageScale]} stroke="white" strokeWidth={1.5 / imageScale}/>}
                      </Group>
                    ))}
                    {!maskView && !inverted && pendingColorSelection && (
                      <KonvaImage image={pendingColorSelection.overlay} width={source.naturalWidth}
                        height={source.naturalHeight} listening={false}/>
                    )}
                    {!maskView && !inverted && polygonPoints.length >= 2 && (
                      <Line
                        points={[...polygonPoints, ...(polygonHover ? [polygonHover.x, polygonHover.y] : [])]}
                        stroke={tool === 'polygon-allow' ? '#63db84' : '#fa6063'}
                        strokeWidth={2 / imageScale} dash={[7 / imageScale, 4 / imageScale]}
                        lineCap="round" listening={false}/>
                    )}
                    {!maskView && !inverted && polygonPoints.length >= 2 && Array.from({ length: polygonPoints.length / 2 }, (_, i) => (
                      <Rect key={'vertex-' + i} x={polygonPoints[i * 2] - 3 / imageScale}
                        y={polygonPoints[i * 2 + 1] - 3 / imageScale}
                        width={6 / imageScale} height={6 / imageScale} fill="#ffffff" listening={false}/>
                    ))}
                    {(maskView || (inverted && tool !== 'lock')) && finalMask && <KonvaImage image={finalMask} width={source.naturalWidth} height={source.naturalHeight} listening={false}/>}
                    {!maskView && locked.map((z, i) => <Rect key={'locked-' + i} x={z.x} y={z.y} width={z.width} height={z.height} fill="rgba(239,68,68,0.24)" stroke="#ff5454" strokeWidth={2 / imageScale} dash={[6 / imageScale, 3 / imageScale]} listening={false}/>)}
                    {!maskView && inverted && tool === 'lock' && draft && <Rect x={draft.x} y={draft.y} width={draft.width} height={draft.height} stroke="#ff5454" strokeWidth={2 / imageScale} listening={false}/>}
                    {collisionHighlight && <KonvaImage image={collisionHighlight} width={source.naturalWidth} height={source.naturalHeight} listening={false}/>}
                  </Group>
                </Layer>
              </Stage>
            ) : <div className="visual-no-image"><ImagePlus size={28}/> Загрузите оригинал или выберите его в «Рабочем месте»</div>}
          </div>
          <div className="visual-stage-meta">
            <span>{source ? source.naturalWidth + ' × ' + source.naturalHeight + ' px' : 'Нет изображения'}</span>
            <span>{actions.length} действий · {editablePercent.toFixed(1)}% разрешено</span>
          </div>
          <button className="visual-export" type="button" onClick={downloadMask} disabled={!source || !maskActions.length || !!maskQC?.invalid || !!maskQC?.leaks}>
            <Download size={17}/> Скачать маску PNG (0 / 255)
          </button>
          {onUseFooter && <button className="visual-export visual-save" type="button" disabled={!canSendFooterMask} onClick={() => {
            if (!canSendFooterMask || !source || !finalMask) return;
            const outlines = actions.filter((action): action is PolygonAction => action.type === 'polygon' && Boolean(action.foreground))
              .map((action): PolygonAction => ({ type: 'polygon', polygon: { ...action.polygon, kind: 'allow' } }));
            const foreground = outlines.length ? renderBinaryMask(finalMask.width, finalMask.height, outlines) : undefined;
            onUseFooter({ source, name: sourceName, mask: finalMask, foreground, kind: currentFooterBase?.kind });
          }}>Передать в FOOTER RND</button>}
          {selectedJob && <button className="visual-export visual-save" type="button" onClick={saveMaskToJob} disabled={!source || !maskActions.length || !!maskQC?.invalid || !!maskQC?.leaks}>
            <ShieldCheck size={17}/> Сохранить маску в задании {selectedJob}
          </button>}
          {error && <div className="jm-error">{error}</div>}
          <p className="visual-hint">Маска включает прямоугольники, кисть, контуры, локальное выделение по цвету и подтверждённые предложения выделения объекта. Выделение по цвету не использует AI и требует ручного подтверждения. В обычном режиме поздние мазки перекрывают ранние. При инверсии явно защищённые области остаются чёрными. Для перемещения увеличенного изображения включи инструмент «Рука». Сохранение маски не изменяет оригинал и не запускает AI.</p>
        </section>
        <section className="visual-panel">
          <div className="visual-panel-title"><ImagePlus size={20}/><h2>До / После</h2></div>
          <div className="visual-picker">
            <label>Загрузить результат<input type="file" accept="image/jpeg,image/png,image/webp" onChange={uploadResult}/></label>
            <span>{result?.name || 'Результат ещё не выбран'}</span>
          </div>
          <div className="visual-polygon-controls">
            <button type="button" onClick={applyPixelLock} disabled={!canCompare || !finalMask || !maskQC || !!maskQC.invalid || !!maskQC.leaks || pixelBusy || !!objectPending || objectBusy || !!pendingColorSelection || !!draft || !!draftStroke || polygonPoints.length > 0}><ShieldCheck size={15}/> {pixelBusy ? 'Обработка…' : 'Применить PIXEL LOCK'}</button>
            <span>Локальный предпросмотр: оригинал, загруженный результат и текущая маска. Без AI API и записи в задание.</span>
            {pixelMessage && <span role="status">{pixelMessage}</span>}
            {activePixelResult && <>
              <span>Восстановлено защищённых пикселей: {activePixelResult.restored} · изменено итоговых: {activePixelResult.changed} · нарушения защиты: {activePixelResult.violations}</span>
              <button type="button" className={!compareFinal ? 'active' : ''} onClick={() => {setShowDiff(false); setCompareFinal(false);}}>AI RESULT / кандидат</button>
              <button type="button" className={compareFinal ? 'active' : ''} onClick={() => {setShowDiff(false); setCompareFinal(true);}}>FINAL / PIXEL LOCK</button>
              <button type="button" disabled={diffBusy} onClick={() => loadDifference('candidate')}>DIFFERENCE MAP / кандидат</button>
              <button type="button" disabled={diffBusy} onClick={() => loadDifference('final')}>DIFFERENCE MAP / FINAL</button>
              {diffBusy && <span role="status">Расчёт карты изменений…</span>}
              {diffMessage && <span role="alert">{diffMessage}</span>}
              {activeDiff && <>
                <span>DIFFERENCE QC итогового файла: {activeDiff.report.qc} · нарушения защиты: {activeDiff.report.protection_violations} · несовпадения с кандидатом в разрешённой зоне: {activeDiff.report.allowed_candidate_mismatches}</span>
                <span>Кандидат изменил защищённых: {activeDiff.report.candidate_protected_changes} · восстановлено: {activeDiff.report.restored_pixels} · итоговых изменений: {activeDiff.report.final_changed_pixels}</span>
                <button type="button" onClick={() => setShowDiff(true)}>Показать карту</button>
                <button type="button" onClick={downloadDifferenceReport}><Download size={15}/> Скачать QC JSON</button>
                <button type="button" onClick={() => {
                  const a = document.createElement('a');
                  a.href = activeDiff.src;
                  a.download = sourceName.replace(/\.[^.]+$/, '') + '_difference_' + activeDiff.report.mode + '.png';
                  a.click();
                }}><Download size={15}/> Скачать карту PNG</button>
              </>}
              <span role="status">{canDownloadFinal ? 'Экспорт FINAL разрешён: DIFFERENCE QC PASS.' : 'Экспорт FINAL заблокирован до успешного DIFFERENCE QC.'}</span>
              <button type="button" disabled={!canDownloadFinal} onClick={() => {
                if (!canDownloadFinal) return;
                const a = document.createElement('a');
                a.href = activePixelResult.src;
                a.download = sourceName.replace(/\.[^.]+$/, '') + '_pixel_lock.png';
                a.click();
              }}><Download size={15}/> Скачать FINAL PNG</button>
              {selectedJob && <button type="button" disabled={!canDownloadFinal || savingVersion} onClick={saveFinalVersion}>
                {savingVersion ? 'Сохраняем…' : 'Сохранить FINAL как версию'}
              </button>}
              {versionMessage?.finalSrc === activePixelResult.src && <span role={versionMessage.error ? 'alert' : 'status'}>{versionMessage.text}</span>}
            </>}
          </div>
          <div className="visual-toolbar visual-compare-modes" role="group" aria-label="Масштаб изображения при сравнении">
            <button type="button" className={compareFit === 'contain' ? 'active' : ''} onClick={() => setCompareFit('contain')}>Вписать целиком</button>
            <button type="button" className={compareFit === 'cover' ? 'active' : ''} onClick={() => setCompareFit('cover')}>Заполнить область</button>
          </div>
          {source && resultImage && !dimensionsMatch && (
            <div className="visual-warning" role="alert">
              Размеры не совпадают: оригинал {source.naturalWidth} × {source.naturalHeight} px,
              результат {resultImage.naturalWidth} × {resultImage.naturalHeight} px.
              Точное сравнение заблокировано. Выберите изображение с тем же разрешением.
            </div>
          )}
          <div className="visual-stage-meta">
            <span>Оригинал: {source ? `${source.naturalWidth} × ${source.naturalHeight} px` : 'не загружен'}</span>
            <span>Результат: {resultImage ? `${resultImage.naturalWidth} × ${resultImage.naturalHeight} px` : 'не загружен'}</span>
          </div>
          <div className="visual-compare" style={canCompare ? {
            aspectRatio: `${source!.naturalWidth} / ${source!.naturalHeight}`,
            height: 'auto', minHeight: 0,
          } : undefined}>
            {showDiff && activeDiff ? (
              <img src={activeDiff.src} alt="DIFFERENCE MAP" style={{width:'100%', height:'100%', objectFit:'contain', imageRendering:'pixelated', display:'block'}}/>
            ) : canCompare ? (
              <ReactCompareSlider
                itemOne={<ReactCompareSliderImage src={sourceUrl!} alt="Оригинал" style={{ objectFit: compareFit, objectPosition: 'center center', width: '100%', height: '100%' }} />}
                itemTwo={<ReactCompareSliderImage src={compareFinal && activePixelResult ? activePixelResult.src : result!.src} alt={compareFinal && activePixelResult ? "FINAL" : "Результат"} style={{ objectFit: compareFit, objectPosition: 'center center', width: '100%', height: '100%' }} />}
                defaultPosition={50}
                style={{ width: '100%', height: '100%', aspectRatio: 'inherit' }}
              />
            ) : <div className="visual-no-image"><ImagePlus size={28}/> {source && resultImage && !dimensionsMatch ? 'Изображения имеют разные размеры' : 'Выберите оригинал и результат для сравнения'}</div>}
          </div>
          {showDiff && activeDiff ? <div className="visual-stage-meta" style={{flexWrap:'wrap', gap:8}}>
            {([['#258d56','Разрешённые изменения','allowed_changed'], ['#505359','Неизменённые','unchanged'], ['#e5a323','Восстановленные','restored'], ['#e53935',activeDiff.report.mode === 'candidate' ? 'Изменения кандидата в защищённой зоне' : 'Нарушения защиты','violation']] as const).map(([color,label,key]) => <span key={key}><span style={{display:'inline-block',width:12,height:12,background:color,marginRight:5}}/>{label}: {activeDiff.report.map_counts[key]}</span>)}
          </div> : <div className="visual-stage-meta"><span>Слева — оригинал</span><span>Справа — {compareFinal && activePixelResult ? "FINAL / PIXEL LOCK" : "кандидат"}</span></div>}
          <p className="visual-hint">Режим «Вписать целиком» сохраняет всё изображение в окне, «Заполнить область» может обрезать края. Перемещайте разделитель для сравнения. Это только визуальная проверка; пиксельный QC и разрешение на публикацию выполняются отдельно.</p>
        </section>
      </div>
    </section>
  );
}
