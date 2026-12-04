import { useRef, useState, type PointerEvent } from 'react';
import './dimensions.css';

type Point = { x: number; y: number };
type Unit = 'мм' | 'см' | 'м';
type Line = { id: number; a: Point; b: Point; offset: Point; value: string; unit: Unit };
type Layout = { lines: Line[]; title: boolean; showWeight: boolean; weight: string };
type Drag = { id: number; field: 'a' | 'b' | 'offset' | 'line'; origin: Point; line: Line; before: Layout };
const clamp = (n: number, from: number, to: number) => Math.min(to, Math.max(from, n));
const labelFor = (line: Line) => [line.value.trim(), line.unit].filter(Boolean).join(' ');
const validValue = (line: Line) => /^\d+(?:[.,]\d+)?(?:\s*[×xх]\s*\d+(?:[.,]\d+)?)*$/i.test(line.value.trim())
  && line.value.split(/[×xх]/i).every(value => Number(value.replace(',', '.')) > 0);
const validWeight = (weight: string) => /^\d+(?:[.,]\d+)?$/.test(weight.trim()) && Number(weight.replace(',', '.')) > 0;
const span = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);

function imageFrom(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Не удалось подготовить слой разметки.'));
    img.src = src;
  });
}

export default function DimensionStudio({ source, name }: { source: HTMLImageElement; name: string }) {
  const width = source.naturalWidth;
  const height = source.naturalHeight;
  const styleScale = Math.min(width, height) / 960;
  const overlayRef = useRef<SVGGElement>(null);
  const serial = useRef(0);
  const dragging = useRef<Drag | null>(null);
  const [layout, setLayout] = useState<Layout>({ lines: [], title: true, showWeight: false, weight: '' });
  const [history, setHistory] = useState<Layout[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [drawing, setDrawing] = useState(false);
  const [first, setFirst] = useState<Point | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const active = layout.lines.find(line => line.id === selected);
  const pointOn = (event: PointerEvent<SVGSVGElement>): Point => {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: clamp((event.clientX - box.left) * width / box.width, 0, width),
      y: clamp((event.clientY - box.top) * height / box.height, 0, height) };
  };
  const bounded = (p: Point): Point => ({ x: clamp(p.x, 0, width), y: clamp(p.y, 0, height) });
  const remember = (before: Layout) => setHistory(items => [...items.slice(-39), before]);
  function change(next: Layout) { remember(layout); setLayout(next); setMessage(''); }
  function changeLine(next: Line) { change({ ...layout, lines: layout.lines.map(line => line.id === next.id ? next : line) }); }

  function pointerDown(event: PointerEvent<SVGSVGElement>) {
    if (event.button !== 0 || busy) return;
    const pos = pointOn(event);
    if (drawing) {
      if (!first) { setFirst(pos); return; }
      if (span(first, pos) < 12 * styleScale) { setMessage('Вторая точка слишком близко к первой.'); return; }
      const id = ++serial.current;
      change({ ...layout, lines: [...layout.lines, { id, a: first, b: pos, offset: { x: 0, y: -21 * styleScale }, value: '', unit: 'см' }] });
      setSelected(id); setDrawing(false); setFirst(null);
      return;
    }
    const target = (event.target as Element).closest<SVGElement>('[data-dimension]');
    const line = layout.lines.find(item => item.id === Number(target?.dataset.dimension));
    const field = target?.dataset.field as Drag['field'] | undefined;
    if (!line || !field) return;
    setSelected(line.id);
    dragging.current = { id: line.id, field, origin: pos, line, before: layout };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function pointerMove(event: PointerEvent<SVGSVGElement>) {
    const drag = dragging.current;
    if (!drag) return;
    const pos = pointOn(event);
    let dx = pos.x - drag.origin.x;
    let dy = pos.y - drag.origin.y;
    const { a, b, offset } = drag.line;
    let next = { ...drag.line };
    if (drag.field === 'line') {
      dx = clamp(dx, -Math.min(a.x, b.x), width - Math.max(a.x, b.x));
      dy = clamp(dy, -Math.min(a.y, b.y), height - Math.max(a.y, b.y));
      next = { ...next, a: { x: a.x + dx, y: a.y + dy }, b: { x: b.x + dx, y: b.y + dy } };
    } else if (drag.field === 'offset') {
      next.offset = { x: offset.x + dx, y: offset.y + dy };
    } else {
      const field = drag.field;
      const p = bounded({ x: drag.line[field].x + dx, y: drag.line[field].y + dy });
      if (span(p, field === 'a' ? b : a) < 12 * styleScale) return;
      next[field] = p;
    }
    setLayout(prev => ({ ...prev, lines: prev.lines.map(line => line.id === drag.id ? next : line) }));
  }
  function pointerEnd() {
    const drag = dragging.current;
    if (!drag) return;
    dragging.current = null;
    const next = layout.lines.find(line => line.id === drag.id);
    if (next && JSON.stringify(next) !== JSON.stringify(drag.line)) remember(drag.before);
  }
  function undo() {
    const prior = history[history.length - 1];
    if (prior) {
      setLayout(prior); setHistory(history.slice(0, -1)); setFirst(null); setDrawing(false); setMessage('');
    }
  }

  async function exportPng() {
    if (!overlayRef.current || !layout.lines.length || layout.lines.some(line => !validValue(line))
      || (layout.showWeight && !validWeight(layout.weight))) return;
    setMessage(''); setBusy(true);
    let overlayUrl = '';
    try {
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Экспорт недоступен в этом браузере.');
      const overlay = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      overlay.setAttribute('width', String(width)); overlay.setAttribute('height', String(height));
      overlay.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
      overlay.append(overlayRef.current.cloneNode(true));
      overlayUrl = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(overlay)], { type: 'image/svg+xml;charset=utf-8' }));
      ctx.drawImage(source, 0, 0);
      ctx.drawImage(await imageFrom(overlayUrl), 0, 0);
      const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error('Не удалось сохранить PNG.')), 'image/png'));
      const href = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = href; link.download = (name.replace(/\.[^.]+$/, '') || 'ELITECH') + ' РАЗМЕРЫ.png';
      link.click(); window.setTimeout(() => URL.revokeObjectURL(href), 1000);
      setMessage('PNG скачан. Исходник не изменён.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Не удалось экспортировать PNG.');
    } finally { if (overlayUrl) URL.revokeObjectURL(overlayUrl); setBusy(false); }
  }
  const arrow = (tip: Point, end: Point) => {
    const len = span(tip, end);
    const ux = (end.x - tip.x) / len; const uy = (end.y - tip.y) / len;
    const size = Math.min(13 * styleScale, len / 3); const half = size * .37;
    const x = tip.x + ux * size; const y = tip.y + uy * size;
    return tip.x + ',' + tip.y + ' ' + (x - uy * half) + ',' + (y + ux * half) + ' ' + (x + uy * half) + ',' + (y - ux * half);
  };
  return <section className="dimension-studio" aria-label="Редактор размеров">
    <div className="dimension-toolbar">
      <button type="button" onClick={() => { setDrawing(!drawing); setFirst(null); setMessage(''); }}>{drawing ? 'Отменить постановку' : 'Новая линия'}</button>
      <button type="button" onClick={undo} disabled={!history.length || busy}>Отменить правку</button>
      <label><input type="checkbox" checked={layout.title} onChange={event => change({ ...layout, title: event.target.checked })}/> Заголовок «РАЗМЕРЫ»</label>
      <label><input type="checkbox" checked={layout.showWeight} onChange={event => change({ ...layout, showWeight: event.target.checked })}/> Блок «ВЕС»</label>
      {layout.showWeight && <label>Вес, кг <input inputMode="decimal" value={layout.weight} maxLength={14} onChange={event => change({ ...layout, weight: event.target.value })}/></label>}
    </div>
    <p>{drawing ? (first ? 'Поставь вторую точку на фото.' : 'Поставь первую точку на фото.') :
      'Добавь линию по двум точкам. Линию, её концы и подпись можно перетаскивать.'}</p>
    <div className="dimension-preview">
      <img src={source.src} alt="Исходник для разметки" draggable={false} width={width} height={height}/>
      <svg viewBox={'0 0 ' + width + ' ' + height} className={drawing ? 'dimension-drawing' : ''}
        aria-label="Холст разметки" onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerEnd}
        onLostPointerCapture={pointerEnd} onPointerCancel={pointerEnd}>
        {layout.lines.map(line => <line key={line.id} x1={line.a.x} y1={line.a.y} x2={line.b.x} y2={line.b.y} stroke="transparent" strokeWidth={26 * styleScale} data-dimension={line.id} data-field="line" style={{ cursor: 'move' }}/>)}
        <g pointerEvents="none" ref={overlayRef} fontFamily="Arial, Helvetica, sans-serif" fill="#fff" strokeLinejoin="round">
          <g stroke="#191919" strokeOpacity=".64" paintOrder="stroke fill" strokeWidth={3 * styleScale}>
            {layout.title && <text x={width * .045} y={Math.max(52 * styleScale, height * .075)} fontWeight="800" fontSize={43 * styleScale}>РАЗМЕРЫ</text>}
            {layout.showWeight && <g transform={'translate(' + width * .045 + ',' + height * .878 + ')'}>
              <rect x={0} y={0} width={112 * styleScale} height={43 * styleScale} rx={2 * styleScale} fill="#b61925" stroke="none"/>
              <text x={12 * styleScale} y={30 * styleScale} fontSize={24 * styleScale} fontWeight="700" stroke="none">ВЕС</text>
              {layout.weight.trim() && <text x={130 * styleScale} y={30 * styleScale} fontSize={29 * styleScale} fontWeight="700">{layout.weight.trim()} кг</text>}
            </g>}
          </g>
          {layout.lines.map(line => <g key={line.id}>
            <line x1={line.a.x} y1={line.a.y} x2={line.b.x} y2={line.b.y} stroke="#191919" strokeOpacity=".64" strokeWidth={5 * styleScale}/>
            <line x1={line.a.x} y1={line.a.y} x2={line.b.x} y2={line.b.y} stroke="white" strokeWidth={2.2 * styleScale}/>
            <polygon points={arrow(line.a, line.b)} stroke="#191919" strokeOpacity=".64" strokeWidth={styleScale}/>
            <polygon points={arrow(line.b, line.a)} stroke="#191919" strokeOpacity=".64" strokeWidth={styleScale}/>
            {line.value.trim() && <text pointerEvents="auto" data-dimension={line.id} data-field="offset" style={{ cursor: 'move' }} x={(line.a.x + line.b.x) / 2 + line.offset.x}
              y={(line.a.y + line.b.y) / 2 + line.offset.y} textAnchor="middle" paintOrder="stroke fill" stroke="#191919" strokeOpacity=".75"
              strokeWidth={3 * styleScale} fontSize={26 * styleScale} fontWeight="700">{labelFor(line)}</text>}
          </g>)}
        </g>
        {first && <circle cx={first.x} cy={first.y} r={7 * styleScale} fill="#ff938d"/>}
        {active && !drawing && (['a','b'] as const).map(field => <circle key={field} cx={active[field].x} cy={active[field].y}
          r={8 * styleScale} stroke="white" strokeWidth={2 * styleScale} fill="#b61925" data-dimension={active.id} data-field={field} style={{ cursor: 'crosshair' }}/>)}
      </svg>
    </div>
    <div className="dimension-rows">
      {layout.lines.map((line, index) => <div key={line.id} className="dimension-toolbar">
        <button type="button" aria-pressed={selected === line.id} onClick={() => setSelected(line.id)}>Линия {index + 1}</button>
        <label>Размер {index + 1} <input value={line.value} placeholder="21 или 84×48×19" maxLength={30}
          onFocus={() => setSelected(line.id)} onChange={event => changeLine({ ...line, value: event.target.value })}/></label>
        <select aria-label={'Единица ' + (index + 1)} value={line.unit} onChange={event => changeLine({ ...line, unit: event.target.value as Unit })}>
          <option>мм</option><option>см</option><option>м</option>
        </select>
        <button type="button" aria-label={'Удалить линию ' + (index + 1)} onClick={() => change({ ...layout, lines: layout.lines.filter(item => item.id !== line.id) })}>Удалить</button>
      </div>)}
    </div>
    <button type="button" onClick={exportPng} disabled={busy || !layout.lines.length || layout.lines.some(line => !validValue(line)) || (layout.showWeight && !validWeight(layout.weight))}>Скачать PNG</button>
    <span role="status">{message}</span>
  </section>;
}
