"""Conservative mask suggestions for white-background product photographs."""
import numpy as np
from PIL import Image,ImageOps
from scipy import ndimage as ndi

def detect(im):
    size=im.size
    k=1400/max(size)
    small=im.resize(tuple(round(x*k) for x in size),Image.Resampling.LANCZOS)
    y=np.asarray(small.convert('L'),dtype='f')
    white=np.min(np.asarray(small),axis=-1)>232
    label,n=ndi.label(white)
    outer=np.unique(np.r_[label[0],label[-1],label[:,0],label[:,-1]])
    bg=np.isin(label,outer[outer!=0])
    inner=~ndi.maximum_filter(bg,size=9)
    # Bright print. Extend over dark strokes and gaps.
    ink=inner & (y>145) & ((y-ndi.gaussian_filter(y,4))>22)
    ink=ndi.uniform_filter(ink.astype('f'),11)>.044
    # Look for small isolated strokes of either polarity at different thresholds.
    stroke=np.zeros_like(y)
    ys=ndi.gaussian_filter(y,.72)
    local=ys-ndi.gaussian_filter(ys,4)
    for polarity in [1,-1]:
        for level in [5,8,17,31]:
            labels,n=ndi.label(inner & (polarity*local>level),np.ones((3,3)))
            counts=np.bincount(labels.ravel())
            keep=np.zeros(n+1,bool)
            for i,(r,c) in enumerate(ndi.find_objects(labels),1):
                h,w=r.stop-r.start,c.stop-c.start
                if 6<=max(w,h)<=58 and min(w,h)>=2 and 12<=counts[i]<=990 and max(w,h)/min(w,h)<9 and counts[i]<.91*w*h:
                    keep[i]=True
            stroke+=keep[labels] & ((level>5) | (ys<32))
    hits=(stroke>0)
    relief=(ndi.uniform_filter(hits.astype('f'),19)>.105) & (ndi.uniform_filter((stroke>=2).astype('f'),19)>.032)
    seeds=ink | relief
    clusters,n=ndi.label(ndi.maximum_filter(seeds,9))
    area=np.bincount(clusters.ravel(),weights=seeds.ravel())
    extra=seeds & (area[clusters]>=1250)
    seeds &= (area[clusters]>=3000)
    mask=ndi.binary_fill_holes(ndi.maximum_filter(seeds,65) | ndi.maximum_filter(extra,33)) & ~bg
    mo=Image.fromarray(mask).resize(size,Image.Resampling.NEAREST)
    gray=np.asarray(im.convert('L'))
    obj=ndi.binary_fill_holes(gray<237)
    contour=obj ^ ndi.binary_erosion(obj,iterations=max(1,round(.001*max(size))))
    protected=(np.asarray(mo)&obj)|contour
    return protected,obj
