import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Download, ShieldCheck } from 'lucide-react';
import { composeCard, makeFooter, FooterCollisionError, type FooterKind } from './footerEngine';

export type FooterMaskInput = { source: HTMLImageElement; name: string; mask: HTMLCanvasElement; foreground?: HTMLCanvasElement };
type Props = {
  initialSourceUrl?: string;
  initialSourceName?: string;
  passedMask?: FooterMaskInput | null;
  onEditMask?: (highlight?: HTMLCanvasElement) => void;
  onDiscardPassedMask?: () => void;
};
const assetRoot = '/footer-assets/';
const load = (url: string) => new Promise<HTMLImageElement>((resolve, reject) => {
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = () => reject(new Error(url.startsWith(assetRoot)
    ? 'Установите эталоны в frontend/public/footer-assets/'
    : 'Не удалось прочитать изображение'));
  img.src = url;
});

async function loadFile(file: File) {
  const url = URL.createObjectURL(file);
  try {
    return await load(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export default function FooterStudio({ initialSourceUrl, initialSourceName, passedMask, onEditMask, onDiscardPassedMask }: Props) {
  const [kind, setKind] = useState<FooterKind>('FOOTER_02');
  const [seed, setSeed] = useState(() => Math.floor(Math.random()*4294967295));
  const [localFile,setLocalFile] = useState<{url:string;name:string}|null>(null);
  const [replace, setReplace] = useState(Boolean(passedMask));
  const [clean, setClean] = useState<File | null>(null);
  const [mask, setMask] = useState<File | HTMLCanvasElement | null>(passedMask?.mask ?? null);
  const [foreground, setForeground] = useState<File | HTMLCanvasElement | null>(passedMask?.foreground ?? null);
  const [error,setError] = useState('');
  const [collisions, setCollisions] = useState<Pick<FooterCollisionError, 'areas' | 'highlight'> | null>(null);
  const [ready,setReady] = useState(false);
  const [info,setInfo] = useState('');
  const displayCanvas=useRef<HTMLCanvasElement|null>(null);
  const resultCanvas=useRef<HTMLCanvasElement|null>(null);
  const cleanInput = useRef<HTMLInputElement>(null);
  const passedSource = localFile ? undefined : passedMask?.source;
  const src = localFile?.url || initialSourceUrl;
  const sourceName = localFile?.name || passedMask?.name || initialSourceName || 'elitech-card';

  useEffect(() => () => {if(localFile) URL.revokeObjectURL(localFile.url);},[localFile]);
  function chooseFile(event:ChangeEvent<HTMLInputElement>) {
    const file=event.target.files?.[0];
    if(!file) return;
    if(!file.type.startsWith('image/')) {setError('Нужно изображение JPG, PNG или WebP');return;}
    setClean(null);
    setMask(null);
    setForeground(null);
    onDiscardPassedMask?.();
    setLocalFile({url:URL.createObjectURL(file),name:file.name});
    event.target.value='';
  }
  function selectFooter(value:FooterKind) {
    setKind(value);
    // New controlled random variant for each application; no visible accent controls.
    setSeed(Math.floor(Math.random()*4294967295));
  }
  useEffect(() => {
    let cancelled=false;
    setReady(false);
    setError('');
    setCollisions(null);
    resultCanvas.current = null;
    const display = displayCanvas.current;
    display?.getContext('2d')?.clearRect(0, 0, display.width, display.height);
    const showPreview = (output: HTMLCanvasElement) => {
      if (!display) return;
      display.width = output.width;
      display.height = output.height;
      display.getContext('2d')?.drawImage(output, 0, 0);
    };
    if (replace && ((!src && !passedSource) || !mask)) return;
    (async () => {
      const [base, badge, original, cleanedCard, allowedMask, foregroundMask] = await Promise.all([
        load(assetRoot+'footer-base.png'), load(assetRoot+'footer-badge.png'),
        passedSource ?? (src ? load(src) : null),
        replace && clean ? loadFile(clean) : null,
        replace ? (mask instanceof File ? loadFile(mask) : mask) : null,
        replace ? (foreground instanceof File ? loadFile(foreground) : foreground) : null,
      ]);
      if(cancelled)return;
      const { canvas, meta, brands } = makeFooter(base,badge,kind,seed);
      const replacement = allowedMask ? {
        clean: cleanedCard ?? undefined,
        mask: allowedMask,
        foreground: foregroundMask ? { mask: foregroundMask, brands } : undefined,
      } : undefined;
      const output = original ? composeCard(original, canvas, replacement) : canvas;
      if(cancelled)return;
      resultCanvas.current=output;
      showPreview(output);
      const replacementInfo = replacement ? (cleanedCard ? 'Маска проверена · ' : 'Фон восстановлен по маске · ') : '';
      const foregroundInfo = foregroundMask ? 'Передний план защищён · ' : '';
      setInfo(replacementInfo + foregroundInfo + kind+' · RND seed '+seed+' · диагоналей '+meta.bands.length+' · '+output.width+' × '+output.height+' px');
      setReady(true);
    })().catch(err => {
      if (cancelled) return;
      resultCanvas.current = null;
      setError(err instanceof Error ? err.message : String(err));
      if (err instanceof FooterCollisionError) {
        showPreview(err.preview);
        setCollisions({ areas: err.areas, highlight: err.highlight });
      }
    });
    return () => {cancelled=true;};
  },[kind, seed, src, passedSource, replace, clean, mask, foreground]);
  function download() {
    if(!ready||!resultCanvas.current)return;
    const canvas=resultCanvas.current;
    canvas.toBlob(blob=>{
      if(!blob){setError('Не удалось создать PNG');return;}
      const url=URL.createObjectURL(blob);
      const a=document.createElement('a');
      a.href=url;
      const stem=sourceName.replace(/\.[^.]+$/,'');
      a.download=stem+' '+kind+' RND_'+seed+'.png';
      a.click();
      window.setTimeout(()=>URL.revokeObjectURL(url),2000);
    },'image/png');
  }
  return <section className="visual-tools" style={{maxWidth:1140,margin:'0 auto'}}>
    <div style={{marginBottom:24}}>
      <div className="eyebrow">ELITECH FOOTER RND · PREPRODUCTION</div>
      <h1>Фирменные футеры</h1>
      <p>Оригинальный логотип и знак гарантии не генерируются. Случайно меняются только диагональные красные полосы внутри плашки.</p>
    </div>
    <div className="panel" style={{marginBottom:18}}>
      <h2>Выбор шаблона</h2>
      <div style={{display:'flex',gap:12,flexWrap:'wrap',marginBottom:15}}>
        <button type="button" className={kind==='FOOTER_01'?'active':''} onClick={()=>selectFooter('FOOTER_01')} aria-pressed={kind==='FOOTER_01'}>FOOTER_01 · гарантия 2 года</button>
        <button type="button" className={kind==='FOOTER_02'?'active':''} onClick={()=>selectFooter('FOOTER_02')} aria-pressed={kind==='FOOTER_02'}>FOOTER_02 · без знака</button>
      </div>
      <label style={{display:'block',marginBottom:14}}>
        <strong>{replace ? 'Исходная карточка' : 'Исходная карточка (необязательно)'}</strong>
        <input style={{display:'block',marginTop:8}} type="file" accept="image/png,image/jpeg,image/webp" onChange={chooseFile}/>
      </label>
      <label style={{display:'block',marginBottom:14}}>
        <input type="checkbox" checked={replace} onChange={event => {
          setReplace(event.target.checked);
          setClean(null);
          setMask(null);
          setForeground(null);
        }} /> Заменить старый футер
      </label>
      {replace ? <>
        {passedMask && mask === passedMask.mask && <div>
          <p>Исходник {passedMask.name} и маска переданы из редактора.</p>
          <button type="button" onClick={() => onEditMask?.(collisions?.highlight)}>Уточнить маску в редакторе</button>
        </div>}
        <label style={{display:'block',marginBottom:14}}>
          PNG-маска из «Маски / До–После»
          <input key={src} style={{display:'block'}} type="file" accept="image/png" onChange={event => setMask(event.target.files?.[0] ?? null)} />
        </label>
        <label style={{display:'block',marginBottom:14}}>
          PNG-маска переднего плана (необязательно)
          <input key={src} style={{display:'block'}} type="file" accept="image/png" onChange={event => setForeground(event.target.files?.[0] ?? null)} />
        </label>
        {foreground && <p style={{fontSize:13,opacity:.8}}>Белая зона маски переднего плана остаётся поверх футера. Проверьте края товара и читаемость текста на плашке.</p>}
        <p style={{fontSize:13,opacity:.8}}>Белым выделите старую плашку, старый знак и область под новым футером. Текст и товар оставьте на чёрном фоне маски. Для однотонного или градиентного фона проверьте автоматическое восстановление на предпросмотре.</p>
        <label style={{display:'block',marginBottom:14}}>
          Очищенная карточка без старой плашки и знака (необязательно)
          <input ref={cleanInput} key={src} style={{display:'block'}} type="file" accept="image/png,image/jpeg,image/webp" onChange={event => setClean(event.target.files?.[0] ?? null)} />
        </label>
        {clean && <button type="button" onClick={() => {
          if (cleanInput.current) cleanInput.current.value = '';
          setClean(null);
        }}>Восстановить фон по маске</button>}
      </> : <p style={{fontSize:13,opacity:.8}}>Без карточки показывается сам футер. Для наложения загрузите карточку со свободным нижним краем.</p>}
      <div style={{display:'flex',alignItems:'center',gap:12,flexWrap:'wrap',margin:'12px 0'}}>
        <button type="button" disabled={!ready} onClick={download}><Download size={15}/> Скачать PNG</button>
        <span style={{fontSize:13}}><ShieldCheck size={15} style={{verticalAlign:'middle',marginRight:5}}/>Проверка неизменности логотипа и альфа-канала</span>
      </div>
      {error && <div role="alert" style={{color:'#ff7070',marginBottom:12}}>{error}</div>}
      {collisions && <div aria-label="Обозначения на предпросмотре" style={{display:'flex',gap:12,flexWrap:'wrap',marginBottom:10}}>
        {collisions.areas.protected && <span style={{color:'#ffd36a'}}>Жёлтым отмечены защищённые пиксели под футером</span>}
        {collisions.areas.brand && <span style={{color:'#66e3ff'}}>Голубым отмечены перекрытые фирменные элементы</span>}
      </div>}
      {ready && <div role="status" style={{fontSize:13,opacity:.8,marginBottom:10}}>{info}</div>}
      <canvas ref={displayCanvas} role="img" aria-label={collisions ? 'Карта пересечений футера' : 'Предпросмотр футера'} style={{display:'block',width:'100%',height:'auto',maxHeight:'75vh',objectFit:'contain',background:'#fafafa',borderRadius:8}}/>
    </div>
    <p style={{fontSize:13,opacity:.75}}>Статус: визуально одобренные сборочные кандидаты. Пиксельный QC проверяет неизменность правой области логотипа и прозрачности при RND, но не подтверждает фирменную идентичность источника. Массовое применение и публикация отключены.</p>
  </section>;
}
