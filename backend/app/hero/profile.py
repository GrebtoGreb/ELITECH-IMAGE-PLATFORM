from pathlib import Path
from .qwen import MODEL
from .. import magnific

GUIDE = Path(__file__).with_name("G03.jpg")
CAMERA = """HERO CAMERA. Rephotograph the item from photograph 1 from a LOW three-quarter camera position. Place the camera slightly below the product, 35 degrees to the left of the front, aimed UP 17 degrees at its center, 65 mm equivalent lens, zero camera roll. The viewer should look UP at the subject. Top faces recede from sight and the lower edges of projecting forms come into view. Preserve the identifying side. Natural short telephoto perspective. Do not rotate or tilt the product itself. Keep every part in frame with clean margins on every side, centered on seamless pure white with a soft realistic shadow directly beneath. No duplicate views, hands, props, graphics or captions.
PRODUCT IDENTITY. Use photograph 1 as evidence for geometry and details. RIGID BODY. Freeze the entire assembly as one rigid object. Only the camera moves. One shared perspective for every part. Retain the actual dimensions, angles at joints, axes, lengths, fasteners, grips, vents, colors, materials, controls and cable routing seen in the photos. Never tilt a handle independently, bend a straight component or detach a connection. Respect natural occlusion even when a marking is partly hidden. Keep undocumented details in natural shadow. Preserve all original lettering, numbers, logos, labels and symbols in their actual positions. Do not duplicate or invent lettering.
HERO LIGHTING. Sculpt the shape with a broad feathered silver-grey softbox reflection from high camera left, fading toward rich blacks, and a narrow satin highlight along the far edges from back right. Preserve fine polymer grain, true saturated colors and shadow detail. Let metal reflect crisp white strips. Retain transparent surfaces with subtle edge reflections. Maintain the exact original finishes. Avoid clipped glare, halos or artificial glow."""
DETAIL = " Photograph 2 shows the same model. Use it only to verify details of the assembled product in image 1."
GUIDANCE = " The last image is an abstract grey guide for camera perspective only. Never copy its shapes or include the guide in the output."


def camera_prompt(job):
    return CAMERA + (GUIDANCE if job['provider']=='magnific_nano_banana' else '') + "\n\nТехническое задание\n" + (job.get("prompt_prepared") or job["prompt_original"])


def metadata(job):
    return {"mode":"camera","profile":"G03","model":MODEL if job['provider']=='hero_qwen' else magnific.MODEL,
            "review":"visual_required"}
