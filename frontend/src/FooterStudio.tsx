import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Download, ShieldCheck } from 'lucide-react';
import { composeCard, makeFooter, type FooterKind } from './footerEngine';

type Props = { initialSourceUrl?: string; initialSourceName?: string };
const assetRoot = '/footer-assets/';
const load = (url: string) => new Promise<HTMLImageElement>((resolve, reject) => {
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = () => reject(new Error('Не загружен графический эталон: ' + url));
  img.src = url;
});

export default function FooterStudio({initialSourceUrl,initialSourceName}: Props) {
  const [kind, setKind] = useState<FooterKind>('FOOTER_02');
  const [seed, setSeed] = useState(() => Math.floor(Math.random()*4294967295));
  const [localFile,setLocalFile] = useState<{url:string;name:string}|null>(null);
  const [error,setError] = useState('');
  const [ready,setReady] = useState(false);
  const [info,setInfo] = useState('');
  const displayCanvas=useRef<HTMLCanvasElement|null>(null);
  const resultCanvas=useRef<HTMLCanvasElement|null>(null);
  const src=localFile?.url || initialSourceUrl;
  const sourceName=localFile?.name || initialSourceName || 'elitech-card';

  useEffect(() => () => {if(localFile) URL.revokeObjectURL(localFile.url);},[localFile]);
  function chooseFile(event:ChangeEvent<HTMLInputElement>) {
    const file=event.target.files?.[0];
    if(!file) return;
    if(!file.type.startsWith('image/')) {setError('Нужно изображение JPG, PNG или WebP');return;}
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
    (async () => {
      const [base,badge,original] = await Promise.all([
        load(assetRoot+'footer-base.png'), load(assetRoot+'footer-badge.png'),
        src ? load(src) : Promise.resolve(null),
      ]);
      if(cancelled)return;
      const {canvas,meta}=makeFooter(base,badge,kind,seed);
      const output=original?composeCard(original,canvas):canvas;
      if(cancelled)return;
      resultCanvas.current=output;
      const dest=displayCanvas.current;
      if(!dest)return;
      dest.width=output.width;dest.height=output.height;
      dest.getContext('2d')?.drawImage(output,0,0);
      setInfo(kind+' · RND seed '+seed+' · диагоналей '+meta.bands.length+' · '+output.width+' × '+output.height+' px');
      setReady(true);
    })().catch(err=>{if(!cancelled){resultCanvas.current=null;setError(err instanceof Error?err.message:String(err));}});
    return () => {cancelled=true;};
  },[kind,seed,src]);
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
        <strong>Исходная карточка (необязательно)</strong>
        <input style={{display:'block',marginTop:8}} type="file" accept="image/png,image/jpeg,image/webp" onChange={chooseFile}/>
      </label>
      <p style={{fontSize:13,opacity:.8}}>Без карточки показывается сам футер. При загрузке изображения футер накладывается по нижнему краю без изменения размеров карточки. Исходный файл не перезаписывается.</p>
      <div style={{display:'flex',alignItems:'center',gap:12,flexWrap:'wrap',margin:'12px 0'}}>
        <button type="button" disabled={!ready} onClick={download}><Download size={15}/> Скачать PNG</button>
        <span style={{fontSize:13}}><ShieldCheck size={15} style={{verticalAlign:'middle',marginRight:5}}/>Проверка неизменности логотипа и альфа-канала</span>
      </div>
      {error && <div role="alert" style={{color:'#ff7070',marginBottom:12}}>{error}. Установите эталоны в frontend/public/footer-assets/.</div>}
      {ready && <div role="status" style={{fontSize:13,opacity:.8,marginBottom:10}}>{info}</div>}
      <canvas ref={displayCanvas} style={{display:'block',width:'100%',height:'auto',maxHeight:'75vh',objectFit:'contain',background:'#fafafa',borderRadius:8}}/>
    </div>
    <p style={{fontSize:13,opacity:.75}}>Статус: визуально одобренные сборочные кандидаты. Пиксельный QC проверяет неизменность правой области логотипа и прозрачности при RND, но не подтверждает фирменную идентичность источника. Массовое применение и публикация отключены.</p>
  </section>;
}
