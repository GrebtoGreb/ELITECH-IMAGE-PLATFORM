"""HERO LIGHTING on the source pixel grid. Local, no external calls."""
import io
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage as nd

from ..pixel_lock import _decode
from .detect import detect
from .lock import apply_gain, check


def png(image, **options):
    out = io.BytesIO()
    image.save(out, format="PNG", **options)
    return out.getvalue()


def read_source(data):
    image = _decode(data)
    with Image.open(io.BytesIO(data)) as original:
        if original.getexif().get(274, 1) != 1:
            raise ValueError("Создайте рабочую копию с нормализованной ориентацией.")
        if original.mode not in ("RGB", "RGBA", "L") or "transparency" in original.info:
            raise ValueError("Нужна фотография RGB на белом фоне.")
        icc = original.info.get("icc_profile")
    if min(image.size) < 100 or image.getchannel("A").getextrema()[0] != 255:
        raise ValueError("Нужен непрозрачный снимок на белом фоне от 100 пикселей.")
    return image.convert("RGB"), icc


def permission(payload, size):
    if payload is None:
        return np.ones(size[::-1], bool)
    m = _decode(payload, True)
    if m.size != size:
        raise ValueError("Размер маски отличается от оригинала")
    colors = m.getcolors(maxcolors=2)
    if not colors or any(c not in ((0,0,0,255),(255,255,255,255)) for _, c in colors):
        raise ValueError("Нужна чёрно-белая маска 0/255")
    return np.asarray(m.getchannel('R')) == 255


def rectangles(size, boxes):
    out = Image.new("1", size)
    draw = ImageDraw.Draw(out)
    for x, y, u, v in boxes:
        if not (0 <= x < u <= size[0] and 0 <= y < v <= size[1]):
            raise ValueError("Прямоугольник выходит за границы кадра")
        draw.rectangle((x, y, u-1, v-1), fill=1)
    return np.asarray(out)


def studio(image, obj):
    # Lighting gradients are derived at reduced resolution. Only scalar gain
    # returns to the source grid. No warp or replacement of product pixels.
    thumb = image.copy()
    thumb.thumbnail((900, 900))
    grey = np.asarray(thumb.convert('L'), dtype=np.float32)
    fg = np.array(Image.fromarray(obj).resize(thumb.size, Image.Resampling.NEAREST))
    sigma = max(2, min(thumb.size)/40)
    def blur(arr):
        return nd.gaussian_filter(arr.astype('f'), sigma)
    base = blur(grey*fg)/np.maximum(.002, blur(fg))
    y, x = np.indices(grey.shape, dtype='f')
    soft = blur(fg)
    dy, dx = np.gradient(soft)
    key = np.clip(sigma*(dx + dy*.7), -.35, .35)
    roll = .075 - .13*y/grey.shape[0] - .05*x/grey.shape[1]
    contrast = .16*np.tanh((grey-base)/35)
    field = np.where(fg, 1 + roll + contrast + .45*key + .65*np.maximum(-dx*sigma,0), 1)
    return np.array(Image.fromarray(field.astype('f')).resize(image.size, Image.Resampling.BILINEAR))


def render(source, job_mask, spec, candidate=None, mask_only=False):
    image, icc = read_source(source)
    locked, product = detect(image)
    # Interior white voids (cable loops, handles) should never receive gain.
    editable = product & ~locked & permission(job_mask, image.size)
    editable &= np.asarray(image.convert('L')) < 237
    editable &= ~rectangles(image.size, spec.protect)
    if spec.mode == "fix":
        if not spec.fix:
            raise ValueError("Выделите участок локальной правки")
        editable &= rectangles(image.size, spec.fix)
    if not editable.any() or not locked.any():
        raise ValueError("Нет надёжной области для обработки. Проверьте исходник и маску задания.")
    mask = png(Image.fromarray(editable))
    if mask_only:
        return mask
    rgb = np.asarray(image)
    if spec.mode == "fix":
        if not candidate:
            raise ValueError("Выберите исправленный файл")
        patch, _ = read_source(candidate)
        if patch.size != image.size:
            raise ValueError("Локальная правка требует совпадения размеров с оригиналом")
        result = rgb.copy()
        result[editable] = np.asarray(patch)[editable]
    else:
        if candidate:
            raise ValueError("Для света дополнительный файл не нужен")
        result = apply_gain(rgb, studio(image, product), editable, ~editable)
    data = png(Image.fromarray(result), icc_profile=icc)
    actual = np.asarray(_decode(data).convert("RGB"))
    qc = check(rgb, actual, editable, ~editable)
    if qc["locked_changes"] or not qc["changed"]:
        raise ValueError("Контроль маски не пройден или нет изменений")
    return data, mask, qc
