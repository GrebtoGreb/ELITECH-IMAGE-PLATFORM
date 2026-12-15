"""Numerical guard for a lighting pipeline on the ORIGINAL pixel grid.
RGB uint8 inputs, bool masks, 2D exposure gain (1 = unchanged).
No file I/O.  See README for the limits of this contract.
"""
import numpy as np
from scipy.ndimage import gaussian_filter, distance_transform_edt

def _validate(rgb, editable, protected):
    if rgb.ndim!=3 or rgb.shape[2]!=3 or rgb.dtype!=np.uint8:
        raise ValueError("RGB uint8 required")
    if any(m.dtype!=np.bool_ or m.shape!=rgb.shape[:2] for m in (editable,protected)):
        raise ValueError("Expected two boolean masks at original resolution")
    if not protected.any():raise ValueError("No protected pixels supplied")

def check(original,candidate,editable,protected):
    _validate(original,editable,protected)
    if candidate.shape!=original.shape or candidate.dtype!=original.dtype:raise ValueError("Pixel grid mismatch")
    changed=(candidate!=original).any(axis=2)
    bad=changed & (protected | ~editable)
    return dict(locked_changes=int(bad.sum()),changed=int(changed.sum()),status='BLOCK' if bad.any() else 'MASK_OK')

def apply_gain(original,gain,editable,protected):
    _validate(original,editable,protected)
    if gain.shape!=original.shape[:2] or gain.dtype.kind not in 'fiu' or not np.isfinite(gain).all() or gain.min()<=0:
        raise ValueError("Positive finite 2D gain required")
    free=editable & ~protected
    if not free.any():return original.copy()
    scale=max(2,min(free.shape)/70)
    smoothed=gaussian_filter(np.clip(gain.astype(np.float32),0.8,1.2),sigma=scale)
    falloff=np.clip((distance_transform_edt(free)-1)/max(2,scale*.45),0,1)
    factor=1+(smoothed-1)*falloff
    out=original.copy()
    out[free]=np.clip(np.rint(original[free].astype(np.float32)*factor[free,None]),0,255).astype(np.uint8)
    if check(original,out,editable,protected)['locked_changes']:raise RuntimeError('Lock violation')
    return out
