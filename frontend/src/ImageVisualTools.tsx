import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Image as KonvaImage, Layer, Rect, Stage } from 'react-konva';
import { ReactCompareSlider, ReactCompareSliderImage } from 'react-compare-slider';
import { Download, Eraser, ImagePlus, RotateCcw, ShieldCheck, SquareDashedMousePointer } from 'lucide-react';

type Region = { x: number; y: number; width: number; height: number; kind: 'allow' | 'protect' };
type Tool = Region['kind'];

function useLoadedImage(src: string | null) {
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  useEffect(() => {
    setImage(null);
    if (!src) return;
    const img = new Image();
    img.onload = () => setImage(img);
    img.onerror = () => setImage(null);
    img.src = src;
    return () => { img.onload = null; img.onerror = null; };
  }, [src]);
  return image;
}

function exportBinaryMask(width: number, height: number, regions: Region[]): string {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Не удалось открыть Canvas');
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, width, height);
  for (const region of regions) {
    ctx.fillStyle = region.kind === 'allow' ? '#ffffff' : '#000000';
    ctx.fillRect(Math.round(region.x), Math.round(region.y), Math.round(region.width), Math.round(region.height));
  }
  return canvas.toDataURL('image/png');
}

type Props = { initialSourceUrl?: string | null; initialSourceName?: string | null };

export default function ImageVisualTools({ initialSourceUrl, initialSourceName }: Props) {
  const [localSource, setLocalSource] = useState<{ src: string; name: string } | null>(null);
  const [localResult, setLocalResult] = useState<{ src: string; name: string } | null>(null);
  const [tool, setTool] = useState<Tool>('allow');
  const [compareFit, setCompareFit] = useState<'contain' | 'cover'>('contain');
  const [regions, setRegions] = useState<Region[]>([]);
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

  const sourceUrl = localSource?.src || initialSourceUrl || null;
  const sourceName = localSource?.name || initialSourceName || 'source';
  const source = useLoadedImage(sourceUrl);
  const result = localResult;
  const resultImage = useLoadedImage(result?.src || null);
  const dimensionsMatch = Boolean(source && resultImage &&
    source.naturalWidth === resultImage.naturalWidth &&
    source.naturalHeight === resultImage.naturalHeight);
  const canCompare = Boolean(source && result && resultImage && dimensionsMatch);

  // The preview is scaled, but all stored coordinates remain source-resolution.
  const scale = source
    ? Math.min(1, Math.min(containerWidth / source.naturalWidth, 580 / source.naturalHeight))
    : 1;
  const displayWidth = source ? Math.round(source.naturalWidth * scale) : 0;
  const displayHeight = source ? Math.round(source.naturalHeight * scale) : 0;

  const editablePercent = useMemo(() => {
    if (!source || !regions.length) return 0;
    // Approximate coverage for the interface only; export is pixel-exact.
    const sample = 100;
    let count = 0;
    for (let y = 0; y < sample; y++) {
      for (let x = 0; x < sample; x++) {
        const px = (x + .5) * source.naturalWidth / sample;
        const py = (y + .5) * source.naturalHeight / sample;
        let allowed = false;
        for (const r of regions) {
          if (px >= r.x && px < r.x + r.width && py >= r.y && py < r.y + r.height) {
            allowed = r.kind === 'allow';
          }
        }
        if (allowed) count++;
      }
    }
    return count / 100;
  }, [source, regions]);

  function uploadSource(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError('Для маски выберите изображение JPG, PNG или WEBP.');
      return;
    }
    setLocalSource({ src: URL.createObjectURL(file), name: file.name });
    setRegions([]);
    setDraft(null);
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
      x: Math.max(0, Math.min(source.naturalWidth, pos.x / scale)),
      y: Math.max(0, Math.min(source.naturalHeight, pos.y / scale)),
    };
  }

  function begin(event: any) {
    const pos = point(event.target.getStage());
    if (!pos) return;
    dragOrigin.current = pos;
    setDraft({ ...pos, width: 0, height: 0, kind: tool });
  }

  function move(event: any) {
    if (!dragOrigin.current) return;
    const pos = point(event.target.getStage());
    if (!pos) return;
    const start = dragOrigin.current;
    setDraft({
      x: Math.min(start.x, pos.x),
      y: Math.min(start.y, pos.y),
      width: Math.abs(pos.x - start.x),
      height: Math.abs(pos.y - start.y),
      kind: tool,
    });
  }

  function finish() {
    dragOrigin.current = null;
    if (draft && draft.width >= 2 && draft.height >= 2) {
      setRegions(current => [...current, draft]);
    }
    setDraft(null);
  }

  function downloadMask() {
    if (!source || !regions.length) {
      setError('Сначала нарисуйте хотя бы одну разрешённую область.');
      return;
    }
    try {
      const url = exportBinaryMask(source.naturalWidth, source.naturalHeight, regions);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = sourceName.replace(/\.[^.]+$/, '') + '_edit_mask.png';
      anchor.click();
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка экспорта маски');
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
      <div className="visual-grid">
        <section className="visual-panel">
          <div className="visual-panel-title"><SquareDashedMousePointer size={20}/><h2>Редактор маски</h2></div>
          <div className="visual-picker">
            <label>Загрузить оригинал<input type="file" accept="image/jpeg,image/png,image/webp" onChange={uploadSource}/></label>
            <span>{source ? sourceName : 'Изображение не выбрано'}</span>
          </div>
          <div className="visual-toolbar">
            <button type="button" className={tool === 'allow' ? 'active' : ''} onClick={() => setTool('allow')}>
              <SquareDashedMousePointer size={15}/> Разрешить изменение
            </button>
            <button type="button" className={tool === 'protect' ? 'active' : ''} onClick={() => setTool('protect')}>
              <ShieldCheck size={15}/> Защитить область
            </button>
            <button type="button" onClick={() => setRegions(current => current.slice(0, -1))} disabled={!regions.length}>
              <RotateCcw size={15}/> Отменить
            </button>
            <button type="button" onClick={() => setRegions([])} disabled={!regions.length}>
              <Eraser size={15}/> Очистить
            </button>
          </div>
          <div className="visual-stage-holder" ref={holderRef}>
            {source ? (
              <Stage
                width={displayWidth} height={displayHeight}
                onMouseDown={begin} onMouseMove={move} onMouseUp={finish}
                onTouchStart={begin} onTouchMove={move} onTouchEnd={finish}
                style={{ cursor: 'crosshair', touchAction: 'none' }}
              >
                <Layer>
                  <KonvaImage image={source} width={displayWidth} height={displayHeight}/>
                  {[...regions, ...(draft ? [draft] : [])].map((region, index) => (
                    <Rect key={index}
                      x={region.x * scale} y={region.y * scale}
                      width={region.width * scale} height={region.height * scale}
                      fill={region.kind === 'allow' ? 'rgba(78,216,118,0.25)' : 'rgba(235,65,67,0.26)'}
                      stroke={region.kind === 'allow' ? '#63db84' : '#fa6063'}
                      strokeWidth={1.5}
                      listening={false}
                    />
                  ))}
                </Layer>
              </Stage>
            ) : <div className="visual-no-image"><ImagePlus size={28}/> Загрузите оригинал или выберите его в «Рабочем месте»</div>}
          </div>
          <div className="visual-stage-meta">
            <span>{source ? source.naturalWidth + ' × ' + source.naturalHeight + ' px' : 'Нет изображения'}</span>
            <span>{regions.length} областей · ≈{editablePercent.toFixed(1)}% разрешено</span>
          </div>
          <button className="visual-export" type="button" onClick={downloadMask} disabled={!source || !regions.length}>
            <Download size={17}/> Скачать маску PNG (0 / 255)
          </button>
          {error && <div className="jm-error">{error}</div>}
          <p className="visual-hint">Области задаются прямоугольниками. Наложенная позднее защищённая область исключает участок из разрешённой маски. Это предварительный редактор: автоматическое распознавание и передача маски в AI пока не подключены.</p>
        </section>
        <section className="visual-panel">
          <div className="visual-panel-title"><ImagePlus size={20}/><h2>До / После</h2></div>
          <div className="visual-picker">
            <label>Загрузить результат<input type="file" accept="image/jpeg,image/png,image/webp" onChange={uploadResult}/></label>
            <span>{result?.name || 'Результат ещё не выбран'}</span>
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
            {canCompare ? (
              <ReactCompareSlider
                itemOne={<ReactCompareSliderImage src={sourceUrl!} alt="Оригинал" style={{ objectFit: compareFit, objectPosition: 'center center', width: '100%', height: '100%' }} />}
                itemTwo={<ReactCompareSliderImage src={result!.src} alt="Результат" style={{ objectFit: compareFit, objectPosition: 'center center', width: '100%', height: '100%' }} />}
                defaultPosition={50}
                style={{ width: '100%', height: '100%', aspectRatio: 'inherit' }}
              />
            ) : <div className="visual-no-image"><ImagePlus size={28}/> {source && resultImage && !dimensionsMatch ? 'Изображения имеют разные размеры' : 'Выберите оригинал и результат для сравнения'}</div>}
          </div>
          <div className="visual-stage-meta"><span>Слева — оригинал</span><span>Справа — результат</span></div>
          <p className="visual-hint">Режим «Вписать целиком» сохраняет всё изображение в окне, «Заполнить область» может обрезать края. Перемещайте разделитель для сравнения. Это только визуальная проверка; пиксельный QC и разрешение на публикацию выполняются отдельно.</p>
        </section>
      </div>
    </section>
  );
}
