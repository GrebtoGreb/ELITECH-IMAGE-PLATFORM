"""HERO SELECT v0.1. Local triage for the ELITECH studio archive."""
import argparse, hashlib, json, re
from pathlib import Path
from PIL import Image, ImageOps

NAME = re.compile(r'([0-9]{6})_([0-9]{2})\.(?:jpg|jpeg|png|webp)',re.I)
LABELS = Path(__file__).with_name('review.json')

def inspect(path):
    match = NAME.fullmatch(path.name)
    if not match:
        raise ValueError('Некорректное имя')
    h=hashlib.sha256()
    with path.open('rb') as f:
        for b in iter(lambda:f.read(1024*1024),b''):
            h.update(b)
    with Image.open(path) as im:
        if getattr(im,'n_frames',1)!=1:
            raise ValueError('Несколько кадров')
        w,hgt=im.size
        if im.getexif().get(274) in (5,6,7,8):
            w,hgt=hgt,w
        im.draft('RGB',(480,480))
        t=ImageOps.exif_transpose(im)
        if 'A' in t.getbands() or 'transparency' in t.info:
            rgba=t.convert('RGBA')
            t=Image.new('RGB',rgba.size,'white')
            t.paste(rgba,mask=rgba.getchannel('A'))
        t=t.convert('RGB')
        t.thumbnail((420,420))
        m=t.convert('L').point(lambda p:255 if p<210 else 0)
        x,y=m.size
        edges=[m.crop(box) for box in [(0,0,x,2),(0,y-2,x,y),(0,0,2,y),(x-2,0,x,y)]]
        border=max(sum(edge.tobytes())/(255*edge.width*edge.height) for edge in edges)
        box=m.getbbox()
        share=0 if not box else max((box[2]-box[0])/x,(box[3]-box[1])/y)
        aspect=round((box[2]-box[0])/(box[3]-box[1]),3) if box else 0
        clear=border<0.03 and share>=0.40 and min(w,hgt)>=600
    return dict(name=path.name,sku=match[1],idx=match[2],width=w,height=hgt,sha256=h.hexdigest(),aspect=aspect,clear=clear,border=round(border,4))

def choose(group,labels):
    if not group or len({r['sku'] for r in group})!=1: raise ValueError('Нужен один литкод')
    unique={}
    for r in sorted(group,key=lambda v:(v['idx']!='01',v['name'])):
        unique.setdefault(r['sha256'],r)
    ordered=sorted(unique.values(),key=lambda r:(not r['clear'],r['idx']!='01',r['idx']!='00',r['idx']))
    candidates=[r for r in ordered if r['clear']]
    base=[r for r in candidates if r['idx']=='00']
    alt=[r for r in candidates if r['idx']=='01']
    ratio=None
    auto=None
    flag='NO_PAIR'
    if len(base)==len(alt)==1:
        a,b=base[0]['aspect'],alt[0]['aspect']
        ratio=round(max(a/b,b/a),2)
        flag='CHECK_SHAPE' if ratio>1.5 else 'CANDIDATE'
        if flag=='CANDIDATE':
            auto=alt[0]['name']
    for r in ordered:
        a=labels.get(r['sha256'],{})
        r.update(a if a.get('sku')==r['sku'] else {'role':'unknown','note':'Требуется визуальная проверка'})
    verified=next((r for role in ['low','conditional'] for r in candidates if r['role']==role),None)
    if verified:
        route='LIGHTING' if verified['role']=='low' else 'CHECK_CONFIGURATION'
    elif any(r['role']=='unknown' for r in candidates):route='REVIEW'
    elif any(r['role']=='base' for r in candidates):route='NEED_VIEW'
    else:route='REVIEW'
    return dict(sku=group[0]['sku'],auto=auto,flag=flag,ratio=ratio,selected=verified['name'] if verified else None,route=route,images=ordered)

def scan(folder,labels):
    groups={}; errors=[]
    for p in sorted(folder.iterdir()):
        if not p.is_file() or p.is_symlink() or not NAME.fullmatch(p.name):continue
        try:r=inspect(p)
        except (ValueError,OSError,Image.DecompressionBombError) as e:
            errors.append([p.name,type(e).__name__]);continue
        groups.setdefault(r['sku'],[]).append(r)
    return dict(groups=[choose(g,labels) for g in groups.values()],errors=errors)

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder',type=Path)
    parser.add_argument('--blind',action='store_true',help='Без ранее проверенных меток')
    args=parser.parse_args()
    if not args.folder.is_dir():parser.error('Укажите папку с фотографиями')
    labels={} if args.blind or not LABELS.exists() else json.loads(LABELS.read_text(encoding='utf-8'))
    print(json.dumps(scan(args.folder,labels),ensure_ascii=False,indent=2))
