# Job Manifest v1.1.0

Each submitted job has an immutable source record and a JSON manifest. Existing v1.0.0 manifests remain readable; fields introduced in v1.1.0 are optional when reading legacy jobs.

| Field | Meaning |
|---|---|
| schema_version | Manifest schema version |
| job_id | Unique ELI-prefixed identifier |
| status | DRAFT at creation; execution states are reserved for later milestones |
| created_at | UTC timestamp |
| updated_at | UTC timestamp of the last metadata or archive change |
| revision | Monotonically increasing manifest revision |
| archived | Whether the job is hidden from the active queue |
| archived_at | UTC timestamp of archival, otherwise null |
| duplicated_from | Source job ID when this job was created as a duplicate |
| source | Original uploaded file metadata; immutable after intake |
| references | Optional reference-file metadata; immutable after intake |
| operations | Array of selected operations |
| protected_elements | Array of protected visual elements |
| provider | Selected provider adapter key |
| prompt_mode | manual, assist or template |
| prompt_original | User-authored brief |
| prompt_prepared | Reserved for separately generated prompt |
| template | Optional selected prompt template |
| execution | Flags confirming generation, QC and publication state |

The manifest does not store API keys or binary file contents. Files are stored beside the manifest in the job folder.

## Safe metadata editing
Only DRAFT jobs that have not entered execution can be edited. The PATCH endpoint accepts only operations, protected_elements, provider, prompt_mode, prompt_original and template. Source, reference and execution metadata cannot be changed through this endpoint.

Each successful edit increments revision and appends an event to audit_log.jsonl. Archive and restore operations also increment the revision and append audit events.

## Duplication
A duplicate receives a new job ID, a new job folder and independent copies of the source and reference files. It starts as DRAFT with execution, QC and publication flags reset. The original job is not modified.

## Archive
Archiving sets archived and archived_at; it does not delete the job folder or any files. Restoring clears the archive fields. Legacy manifests without archived are treated as active.

## Result versions

Each saved PNG has its own immutable folder under `versions/` in the job directory. `version.json` records the save event, the job revision, source and reference identifiers, the prompt and operations, the PNG checksum, and the protection check. The original source and references stay with the job. The version holds its own copy of the binary mask and difference map when a mask is available. The same bytes saved against the same snapshot and mask return the same version ID.

- `POST /api/jobs/{job_id}/versions` accepts `result` as a PNG and an optional `mask` as an opaque binary PNG. The result dimensions must match the source. When the request omits a mask, the server uses the saved job mask if available.
- `GET /api/jobs/{job_id}/versions` lists versions newest first. Each record includes `PASS`, `FAIL`, or `NOT_RUN` for the protection check. `NOT_RUN` means no mask was available.
- `GET /api/jobs/{job_id}/versions/{version_id}/{filename}` reads `result.png`, `version.json` and any `mask.png` or `difference.png`. `?download=true` requests an attachment response.

In **История заданий → Версии результата**, users can save a PNG, select a previous result, compare it to the original, and download the stored file. **Сохранить FINAL как версию** is available in **Маски / До–После** for a selected job once its final result passes DIFFERENCE QC. An archived job keeps its existing versions available for review. Saving a version leaves execution, approval and publication states unchanged.

## Manual approval

In **Версии результата**, select the checked PNG and click **Принять эту версию**. Approval records the version ID, its PNG SHA-256, and the approval time in the job manifest and audit log. A newer saved version leaves the selected approval in place. The reviewer can replace it by explicitly approving another QC-passed version, or remove it with **Отозвать приёмку**.

`PUT /api/jobs/{job_id}/approval` accepts `version_id` and the current job `revision`. A null `version_id` revokes approval. Acceptance requires a saved QC pass, matching file checksums and job parameters, and compliance with the current job mask if one exists. Editing the brief or changing the saved job mask clears approval. Duplicates start without approval. Publication stays blocked in this workflow.

## Magnific pilot

On macOS, save the API key in the login keychain. Type the key at the command's password prompt.

```bash
security add-generic-password -a magnific -s 'ELITECH Image Platform Magnific' -w
```

The backend reads the entry on first use and keeps the key in memory until restart. Restart the backend after adding or replacing the key. An explicitly configured `MAGNIFIC_API_KEY` takes precedence and is the configuration path on other platforms.

In a Magnific draft, save the mask to the job, then open its Magnific panel in **История заданий**. The preview shows the selected revision, prompt, source and supported image references. Confirm the transfer and credit use to submit that revision. One job can submit one generation. If the submission response is uncertain, check the provider's history before starting another job.

The pilot requests one Nano Banana Pro Flash result at `1K` using the nearest supported aspect ratio (within 2% of the source). **Проверить статус Magnific** checks the recorded task ID. A completed image with matching aspect ratio is resampled to the original dimensions if needed, processed through the saved mask and PIXEL LOCK, checked with DIFFERENCE MAP, and stored as a result version. Human approval remains part of the workflow.

Provider contract: [staging uploads](https://docs.magnific.com/upload-files), [create image](https://docs.magnific.com/api-reference/text-to-image/nano-banana-pro-flash/generate), [task status](https://docs.magnific.com/api-reference/text-to-image/nano-banana-pro-flash/task-by-id).

## HERO LOOK

Select **HERO LOOK** under **Что будем делать?** to request a low camera angle and lighting that reveals the product's shape and materials. Use a position slightly below and to the left as a starting point and choose the rotation that best shows the model. The source defines the model, geometry, parts, accessories, and markings. Use additional images as references for view and lighting. Use views of the same model to establish previously hidden details. Keep the existing background unless the brief requests a change.

During manual review, compare the rendered parts, controls, accessories, and branding with photographs of the same catalog item. Check that the perspective and light add depth while preserving the product's proportions and materials.

The Magnific preview shows the HERO LOOK instructions and the user's brief together before confirmation. A source with a different aspect ratio is centered on the smallest supported canvas. The service removes the added margins before applying the saved mask and storing the result at the original dimensions. In the saved mask, allow the original product and the area its new silhouette may occupy. The rest of the workflow uses the existing confirmed Magnific launch, PIXEL LOCK, DIFFERENCE QC, version history and manual review.
