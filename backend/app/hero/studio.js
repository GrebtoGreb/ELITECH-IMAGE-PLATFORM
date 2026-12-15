const $ = id => document.getElementById(id);
const base = location.pathname.replace(/\/hero\/studio$/, '');
const root = base + '/hero';
const ctx = $('stage').getContext('2d');
let job, source, mask, result, token, quote, endpoint, busy=false, start, view='orig', boxes=[];
const files = [];
window.addEventListener('message', e => {
  if(e.source!==window.parent || e.data?.type!=='hero-identify' || e.origin==='null')return;
  window.parent.postMessage({type:'hero-job',id:base.split('/').pop()},e.origin);
});
const show = (message, error=false) => {
  $('msg').textContent=message;
  $('msg').className=error?'error':'';
};
async function request(path, options={}) {
  const response=await fetch(path,{cache:'no-store',...options});
  if (!response.ok) {
    const data=await response.json().catch(()=>({}));
    throw new Error(typeof data.detail==='string' ? data.detail : 'Ошибка запроса · '+response.status);
  }
  return response;
}
async function json(path, data) {
  return (await request(path,data===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})).json();
}
async function task(fn) {
  if(busy)return;
  busy=true;
  document.querySelector('main').inert=true;
  show('Обработка…');
  try{await fn()}catch(err){show(err.message,true)}
  finally{busy=false;document.querySelector('main').inert=false}
}
function image(url){
  const img=new Image();
  img.src=url;
  return img.decode().then(()=>img);
}
function invalidate(all=true) {
  if(result)URL.revokeObjectURL(result.src);
  result=token=null;
  $('showResult').disabled=$('save').disabled=$('dlResult').hidden=true;
  if(all) {
    if(mask)URL.revokeObjectURL(mask.src);
    mask=null;
    $('showMask').disabled=$('checked').disabled=$('dlMask').hidden=true;
    $('checked').checked=false;
  }
  $('preview').disabled=!$('checked').checked;
  $('stats').textContent='';
}
function draw(which=view, draft=null){
  if(!source)return;
  view=which;
  const c=$('stage'), w=c.width,h=c.height;
  ctx.drawImage(view==='showResult'&&result?result:source,0,0,w,h);
  if(view==='showMask' && mask){
    const orig=ctx.getImageData(0,0,w,h);
    ctx.drawImage(mask,0,0,w,h);
    const m=ctx.getImageData(0,0,w,h).data;
    const a=orig.data;
    for(let i=0;i<a.length;i+=4) if(m[i]<128){
      a[i]*=.58; a[i+1]=a[i+1]*.58+78;a[i+2]=a[i+2]*.58+100;
    }
    ctx.putImageData(orig,0,0);
  }
  for(const [kind,x,y,u,v] of view==='showResult'?[]:draft?[...boxes,draft]:boxes){
    ctx.lineWidth=3;
    ctx.strokeStyle=kind==='fix'?'#00ce76':'#009bbf';
    ctx.strokeRect(x*w/source.naturalWidth,y*h/source.naturalHeight,(u-x)*w/source.naturalWidth,(v-y)*h/source.naturalHeight);
  }
  for(const id of ['orig','showMask','showResult'])$(id).classList.toggle('active',view===id);
}
function point(e){
  const b=$('stage').getBoundingClientRect();
  const limit=x=>Math.min(1,Math.max(0,x));
  return [Math.round(limit((e.clientX-b.left)/b.width)*source.naturalWidth),Math.round(limit((e.clientY-b.top)/b.height)*source.naturalHeight)];
}
function box(e){
  const [x,y]=point(e);
  return [$('tool').value,Math.min(x,start[0]),Math.min(y,start[1]),Math.max(x,start[0]),Math.max(y,start[1])];
}
$('stage').onpointerdown=e=>{
  if(busy || !source || $('local').disabled || !e.isPrimary || e.button!==0)return;
  $('stage').setPointerCapture(e.pointerId); start=point(e);
  if(view==='showResult')draw('orig');
};
$('stage').onpointermove=e=>{if(start && e.isPrimary)draw(view,box(e))};
$('stage').onpointercancel=()=>{start=null;draw()};
$('stage').onpointerup=e=>{
  if(!start||!e.isPrimary)return;
  const b=box(e); start=null;
  if(b[3]>b[1] && b[4]>b[2]){
    boxes.push(b); changed();
  } else draw();
};
function changed(){invalidate();draw('orig');show('Рамок · '+boxes.length+'. Заново проверьте маску.')}
$('undo').onclick=()=>{boxes.pop();changed()};
$('clear').onclick=()=>{boxes=[];changed()};
$('mode').onchange=()=>{
  const fix=$('mode').value==='fix';
  $('patchBox').hidden=$('fixOption').disabled=!fix;
  $('lightInfo').hidden=fix;
  $('tool').value=fix?'fix':'protect';
  boxes=boxes.filter(b=>b[0]==='protect');changed();
};
$('patch').onchange=changed;
$('checked').onchange=()=>{invalidate(false);draw('showMask')};
for(const id of ['orig','showMask','showResult'])$(id).onclick=()=>draw(id);
async function edit(action){
  const form=new FormData(), areas=k=>boxes.filter(b=>b[0]===k).map(b=>b.slice(1));
  if(action==='mask')invalidate();
  if(action==='preview')invalidate(false);
  const spec={revision:job.revision,mode:$('mode').value,approved_mask:$('checked').checked,
    protect:areas('protect'),fix:areas('fix'),save_hash:token||null};
  form.append('settings',JSON.stringify(spec));
  if(spec.mode==='fix' && action!=='mask' && $('patch').files.length)form.append('patch',$('patch').files[0]);
  const res=await request(root+'/edit/'+action,{method:'POST',body:form});
  if(action==='save'){
    const record=await res.json();
    $('save').disabled=true;
    await versions();
    show('Сохранена версия '+record.version_id.slice(2,10)+' · QC '+record.qc.qc+'. Приёмка в истории заданий.');
    return;
  }
  const url=URL.createObjectURL(await res.blob());
  const img=await image(url);
  if(action==='mask'){
    mask=img;
    $('dlMask').href=url;
    $('dlMask').hidden=$('showMask').disabled=$('checked').disabled=false;
    draw('showMask');show('Проверьте голубые области. Защиту можно дополнить рамками.');
  }else{
    result=img;token=res.headers.get('X-Hero-Token');
    $('dlResult').href=url;
    $('dlResult').hidden=$('showResult').disabled=false;
    $('save').disabled=!token;
    $('stats').textContent='Изменено пикселей · '+Number(res.headers.get('X-Hero-Changed')).toLocaleString('ru');
    draw('showResult');show('Проверьте результат перед сохранением версии.');
  }
}
for(const id of ['mask','preview','save'])$(id).onclick=()=>task(()=>edit(id));
async function showSource(){
  invalidate();boxes=[];start=null;
  const index=Number($('source').value);
  const f=files[index];
  $('detail').replaceChildren(new Option('Без дополнительного снимка',''));
  for(const entry of $('source').options){
    if(Number(entry.value)!==index)$('detail').add(new Option(entry.text,entry.value));
  }
  $('detailLabel').hidden=$('provider').value!=='magnific'||$('detail').options.length<2;
  $('local').disabled=true;
  source=null;
  $('stage').width=600;
  $('name').textContent=f.original_name;
  try {
    source=await image(base+'/files/'+encodeURIComponent(f.stored_name));
  } catch {
    $('full').disabled=$('camera').disabled=true;
    throw new Error('Браузер не открыл этот файл. Попробуйте создать рабочую копию.');
  }
  $('full').disabled=false;
  const size=Math.min(1,1600/Math.max(source.naturalWidth,source.naturalHeight));
  $('stage').width=Math.round(size*source.naturalWidth);
  $('stage').height=Math.round(size*source.naturalHeight);
  $('name').textContent=f.original_name+' · '+source.naturalWidth+' × '+source.naturalHeight;
  $('note').textContent=f.note || 'Проверьте ракурс и комплектацию вручную.';
  const large=source.naturalWidth*source.naturalHeight>24000000;
  $('local').disabled=index!==0||large;
  draw('orig');show($('local').disabled?'Для локальных правок создайте рабочую копию.':'Локальный режим · платная генерация не запускалась при открытии.');
  $('full').checked=false;$('camera').disabled=true;
}
$('source').onchange=()=>task(showSource);
async function makeCopy(use, version_id=null){
  const detail=use==="magnific" && $("detail").value!==""?Number($("detail").value):null;
  const data=await json(root+'/copy',{revision:job.revision,index:version_id?0:Number($('source').value),use,version_id,detail,full_edit:use!=='work'&&$('full').checked});
  location.assign('/api/jobs/'+encodeURIComponent(data.job_id)+'/hero/studio');
}
$('copy').onclick=()=>task(()=>makeCopy('work'));
$('camera').onclick=()=>task(()=>makeCopy($('provider').value));
$('full').onchange=()=>{$('camera').disabled=!$('full').checked};
$('provider').onchange=()=>{
  $('detailLabel').hidden=$('provider').value!=='magnific'||$('detail').options.length<2;
  $('providerNote').textContent=$('provider').value==='qwen'?'Один снимок на белом холсте 960 × 1280. Параметры G03 передаются текстом.':'Выбранный кадр, при необходимости деталь того же литкода и образец перспективы G03.';
  $('full').checked=false;$('camera').disabled=true;
};
$('provider').onchange();
async function versions(){
  const data=await json(base+'/versions');
  $('versions').replaceChildren();
  for(const r of data.items){
    const row=document.createElement('p'),a=document.createElement('a');
    a.href=base+'/versions/'+encodeURIComponent(r.version_id)+'/result.png';
    a.textContent='↗ '+r.version_id.slice(2,10)+' · '+(r.hero?.mode||'PNG')+' · '+r.qc.qc;
    a.target='_blank';a.rel='noopener';row.append(a);
    if(r.qc.qc==='PASS'){
      const copy=document.createElement('button');
      copy.textContent='Доработать в копии';
      copy.onclick=()=>task(()=>makeCopy('work',r.version_id));
      row.append(' ',copy);
    }
    $('versions').append(row);
  }
}
function status(run){
  $('poll').hidden=run.state!=='RUNNING';
  $('billing').hidden=$('pay').hidden=true;
  $('prompt').textContent=run.state==='COMPLETE'?'Версия сохранена. Проверьте геометрию, все надписи и комплектность.':run.state==='SUBMISSION_UNKNOWN'?'Статус отправки неизвестен. Проверьте кабинет провайдера перед любым повтором.':run.state;
}
async function camera(){
  if(job.hero_profile!=='G03')return;
  $('external').hidden=false;
  const q=job.provider==='hero_qwen';
  endpoint=q?root+'/qwen':base+'/magnific';
  $('billing').hidden=$('pay').hidden=true;
  $('providerName').textContent='Камера текущего задания · '+(q?'Qwen Image 3 Pro':'Magnific');
  if(job.hero_run||job.magnific){status(job.hero_run||job.magnific);return}
  const data=await json(endpoint);
  quote=q?data:data.preview;
  if(!quote || (!q&&!data.ready)){
    $('billing').hidden=$('pay').hidden=true;
    $('prompt').textContent=data.reason||'Проверьте параметры';return;
  }
  $('billing').hidden=$('pay').hidden=false;
  $('prompt').textContent=quote.files.join(' · ')+'\n'+(quote.size||quote.aspect_ratio)+'\n\n'+quote.prompt;
}
$('agree').onchange=()=>{$('pay').disabled=!$('agree').checked};
$('pay').onclick=()=>task(async()=>{
  if(!$('agree').checked||!quote)return;
  $('agree').checked=false;$('agree').disabled=$('pay').disabled=true;
  const args={confirmed:true,revision:quote.revision};
  if(quote.digest)args.digest=quote.digest;
  show('Отправка одного запроса. Дождитесь ответа.');
  try{
    const reply=await json(endpoint,args);
    location.reload();
  }catch(e){throw new Error(e.message+' Повтор не выполнялся. Обновите страницу для проверки статуса.')}
});
$('poll').onclick=()=>task(async()=>{
  const reply=await json(endpoint+'/check',{});
  if(reply.run.state!=='RUNNING'){location.reload();return}
  status(reply.run);show('Обработка продолжается.');
});
task(async()=>{
  job=await json(base);

  $('id').textContent=job.job_id+' · '+job.status;
  if(job.status==='PROCESSING'){
    $('local').disabled=$('copy').disabled=$('camera').disabled=true;
    $('full').disabled=$('provider').disabled=true;
    await camera();show('Идёт обработка. Проверьте статус в истории или обновите окно позже.');return;
  }
  const list=await json(root+'/select');
  $('id').textContent=job.job_id+' · '+job.status;
  files.push(job.source,...job.references.filter(f=>['image/png','image/jpeg','image/webp'].includes(f.content_type)));
  const routes={LIGHTING:'Есть проверенный ракурс для света.',CHECK_CONFIGURATION:'Проверьте положение деталей.',NEED_VIEW:'Проверьте, достаточно ли виден низ товара.',REVIEW:'Выберите снимок вручную.'};
  $('recommend').textContent=(routes[list.route]||routes.REVIEW)+' '+(list.selected?'Выбор по сверке · '+list.selected:list.auto?'Кандидат · '+list.auto:'')+(list.flag==='CHECK_SHAPE'?' Проверьте различие пропорций.':'');
  $('source').add(new Option(job.source.original_name,'0'));
  for(const info of list.images){
    files[info.index].note=info.note;
    if(info.index)$('source').add(new Option(info.name,String(info.index)));
  }
  await showSource();await versions();await camera();
});
